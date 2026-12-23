import { randomUUID } from "node:crypto";
import type { LoginIndex, LoginStore, SavedAccount } from "./remembered-login.ts";

const unavailable = () => Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
const invalid = () => Error("GEA_LOGIN_SAVED_INVALID");
const indexKey = (scope: string) => JSON.stringify(["accounts", scope]);
const secretKey = (scope: string, key: string) =>
  key === "legacy" ? scope : JSON.stringify(["password", scope, key]);

export type LoginSelection = {
  scope: string;
  revision: string;
  accounts: (SavedAccount & { selection: string })[];
};

export class LoginAccounts {
  private queue = Promise.resolve();

  constructor(private readonly store: LoginStore) {}

  get shared() {
    return this.store.shared === true;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result.catch((error) => {
      if (
        error instanceof Error &&
        ["GEA_LOGIN_SAVED_INVALID", "STALE_LOGIN"].includes(error.message)
      )
        throw error;
      throw unavailable();
    });
  }

  private async cleanup(scope: string, index: LoginIndex) {
    if (!index.retired.length) return;
    for (const key of index.retired) await this.store.write(secretKey(scope, key), null);
    await this.store.write(indexKey(scope), { ...index, retired: [] });
  }

  private async read(scope: string): Promise<LoginIndex> {
    const saved = await this.store.read(indexKey(scope));
    if (saved) {
      if (!("accounts" in saved)) throw unavailable();
      await this.cleanup(scope, saved);
      return { ...saved, retired: [] };
    }
    const old = await this.store.read(scope);
    if (old && !("username" in old)) throw unavailable();
    return {
      revision: "initial",
      accounts: old
        ? [{ username: old.username, secret: old.password ? "legacy" : undefined }]
        : [],
      retired: [],
    };
  }

  private async replace(
    scope: string,
    before: LoginIndex,
    accounts: SavedAccount[],
    password?: string,
    signal?: AbortSignal,
  ) {
    const retired = before.accounts.flatMap((row) =>
      row.secret && !accounts.some((next) => next.secret === row.secret) ? [row.secret] : [],
    );
    if (before.revision === "initial" && before.accounts.length && !before.accounts[0].secret)
      retired.push("legacy");
    const after = { accounts, revision: randomUUID(), retired };
    if (password) {
      const key = randomUUID();
      await this.store.write(indexKey(scope), { ...before, retired: [key] });
      const slot = secretKey(scope, key);
      const username = accounts[0].username;
      await this.store.write(slot, { username, password });
      const check = await this.store.read(slot);
      if (
        !check ||
        !("username" in check) ||
        check.username !== username ||
        check.password !== password
      )
        throw unavailable();
      accounts[0].secret = key;
    }
    if (signal?.aborted) throw Error("STALE_LOGIN");
    await this.store.write(indexKey(scope), after);
    await this.cleanup(scope, after);
  }

  list(scope: string) {
    return this.serial(async () => {
      if (this.shared) return { shared: true, entries: [] };
      const index = await this.read(scope);
      return {
        shared: false,
        entries: index.accounts.map(({ username, secret, paused }) => ({
          username,
          hasPassword: !!secret,
          paused: !!paused,
        })),
      };
    });
  }

  prepare(scope: string): Promise<LoginSelection | undefined> {
    return this.serial(async () => {
      if (this.shared) return;
      const index = await this.read(scope);
      return {
        scope,
        revision: index.revision,
        accounts: index.accounts.map((row) => ({ ...row, selection: randomUUID() })),
      };
    });
  }

  private async current(selection: LoginSelection) {
    if (this.shared) throw invalid();
    const index = await this.read(selection.scope);
    if (index.revision !== selection.revision) throw invalid();
    return index;
  }

  password(selection: LoginSelection, username: string, id: unknown) {
    return this.serial(async () => {
      const row = selection.accounts.find(
        (item) => item.selection === id && item.username === username,
      );
      if (!row?.secret || row.paused) throw invalid();
      const index = await this.current(selection);
      if (
        !index.accounts.some(
          (item) => item.username === username && item.secret === row.secret && !item.paused,
        )
      )
        throw invalid();
      const saved = await this.store.read(secretKey(selection.scope, row.secret));
      if (!saved || !("username" in saved) || saved.username !== username || !saved.password)
        throw invalid();
      return saved.password;
    });
  }

  pause(selection: LoginSelection, username: string) {
    return this.serial(async () => {
      const index = await this.current(selection);
      await this.replace(
        selection.scope,
        index,
        index.accounts.map((row) => (row.username === username ? { ...row, paused: true } : row)),
      );
    });
  }

  save(
    selection: LoginSelection,
    username: string,
    userId: string,
    password: string,
    choice: "none" | "account" | "password",
    reuse: boolean,
    signal: AbortSignal,
  ) {
    return this.serial(async () => {
      const index = await this.current(selection);
      if (signal.aborted) throw Error("STALE_LOGIN");
      const previous = index.accounts.find((row) => row.username === username);
      const rest = index.accounts.filter((row) => row.username !== username);
      if (choice === "none") {
        if (previous) await this.replace(selection.scope, index, rest);
        return;
      }
      const keep = choice === "password" && reuse && previous?.secret !== "legacy";
      if (keep && previous?.userId === userId && index.accounts[0] === previous) return;
      const entry = { username, userId, secret: keep ? previous?.secret : undefined };
      await this.replace(
        selection.scope,
        index,
        [entry, ...rest],
        choice === "password" && !keep ? password : undefined,
        signal,
      );
    });
  }

  forget(
    scope: string,
    action: "password" | "remove" | "clear",
    username?: string,
    userId?: string,
  ) {
    return this.serial(async () => {
      const index = await this.read(scope);
      const accounts = index.accounts.flatMap((row) => {
        if (action === "clear") return [];
        if (userId && row.userId ? userId !== row.userId : username !== row.username) return [row];
        return action === "password" ? [{ username: row.username, userId: row.userId }] : [];
      });
      await this.replace(scope, index, accounts);
    });
  }

  setShared(enabled: boolean, scopes: string[]) {
    return this.serial(async () => {
      if (this.shared === enabled) return;
      if (enabled) {
        for (const scope of scopes) {
          const index = await this.read(scope);
          await this.replace(scope, index, []);
        }
      }
      await this.store.setShared(enabled);
    });
  }
}
