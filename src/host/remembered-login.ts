import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type SavedAccount = { username: string; userId?: string; secret?: string; paused?: boolean };
export type LoginIndex = { accounts: SavedAccount[]; revision: string; retired: string[] };
type Login = { username: string; password?: string };
export interface LoginStore {
  shared: boolean;
  setShared(enabled: boolean): Promise<void>;
  read(scope: string): Promise<Login | LoginIndex | null>;
  write(scope: string, value: Login | LoginIndex | null): Promise<void>;
}

function run(file: string, args: string[], input = "", missing?: number) {
  return new Promise<string>((accept, reject) => {
    const child = execFile(
      file,
      args,
      { windowsHide: true, timeout: 5000, maxBuffer: 65536 },
      (error, stdout) => {
        if (!error) accept(stdout.trim());
        else if (missing !== undefined && error.code === missing) accept("");
        else reject(Error("GEA_LOGIN_STORAGE_UNAVAILABLE"));
      },
    );
    child.stdin?.on("error", () => reject(Error("GEA_LOGIN_STORAGE_UNAVAILABLE")));
    child.stdin?.end(input);
  });
}

function validSecret(key: unknown) {
  return typeof key === "string" && (key === "legacy" || /^[a-f0-9-]{36}$/.test(key));
}

function decode(encoded: string): Login | LoginIndex | null {
  if (!encoded) return null;
  const item = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  if (Array.isArray(item?.accounts)) {
    const { accounts, revision, retired } = item as LoginIndex;
    if (
      typeof revision !== "string" ||
      !Array.isArray(retired) ||
      !retired.every(validSecret) ||
      !accounts.every(
        (row) =>
          typeof row?.username === "string" &&
          row.username.trim() &&
          row.username.length <= 256 &&
          (row.userId === undefined || typeof row.userId === "string") &&
          (row.secret === undefined ||
            (validSecret(row.secret) && !retired.includes(row.secret))) &&
          (row.paused === undefined || typeof row.paused === "boolean"),
      ) ||
      new Set(accounts.map((row) => row.username)).size !== accounts.length
    )
      throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
    return item;
  }
  if (
    typeof item?.username !== "string" ||
    !item.username.trim() ||
    item.username.length > 256 ||
    (item.password !== undefined &&
      (typeof item.password !== "string" || !item.password || item.password.length > 4096))
  )
    throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
  return item;
}

function windowsProtect(action: "Protect" | "Unprotect", scope: string, input: string) {
  const program = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$scope=[Text.Encoding]::ASCII.GetBytes('${scope}')
$result=[Security.Cryptography.ProtectedData]::${action}($data,$scope,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))`;
  return run(
    resolve(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    ),
    ["-NoProfile", "-NonInteractive", "-Command", program],
    input,
  );
}

export function desktopLoginStore(runtimeDir: string): LoginStore | undefined {
  if (!process.env.GEA_DESKTOP_VERSION) return;
  const directory = resolve(runtimeDir);
  const marker = resolve(directory, "shared-computer");
  const mode = {
    shared: existsSync(marker),
    async setShared(enabled: boolean) {
      if (enabled) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(marker, "", { flag: "wx", mode: 0o600 });
      } else await rm(marker, { force: true });
      this.shared = enabled;
    },
  };
  const id = (scope: string) =>
    createHash("sha256")
      .update(JSON.stringify([directory, scope]))
      .digest("hex");
  if (process.platform === "darwin") {
    const service = "cn.synear.gea.remembered-login";
    const security = "/usr/bin/security";
    const read = (scope: string) =>
      run(security, ["find-generic-password", "-s", service, "-a", id(scope), "-w"], "", 44);
    return {
      ...mode,
      async read(scope) {
        return decode(await read(scope));
      },
      async write(scope, value) {
        const account = id(scope);
        if (!value) {
          await run(security, ["delete-generic-password", "-s", service, "-a", account], "", 44);
          return;
        }
        const encoded = Buffer.from(JSON.stringify(value)).toString("base64");
        const command = `add-generic-password -U -s ${service} -a ${account} -w ${encoded}\n`;
        if (command.length >= 4096) throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
        await run(security, ["-i"], command);
        if ((await read(scope)) !== encoded) throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
      },
    };
  }
  if (process.platform === "win32") {
    const file = (scope: string) => resolve(directory, "remembered-login-" + id(scope) + ".dpapi");
    return {
      ...mode,
      async read(scope) {
        let data;
        try {
          data = await readFile(file(scope), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
        return decode(await windowsProtect("Unprotect", id(scope), data));
      },
      async write(scope, value) {
        if (!value) return rm(file(scope), { force: true });
        const data = await windowsProtect(
          "Protect",
          id(scope),
          Buffer.from(JSON.stringify(value)).toString("base64"),
        );
        if (!data) throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = file(scope) + "." + randomUUID();
        try {
          await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
          await rename(temporary, file(scope));
        } finally {
          await rm(temporary, { force: true });
        }
      },
    };
  }
}
