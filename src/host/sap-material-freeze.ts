export type SapMaterial = Readonly<{ plant: string; sku: string }>;
export type SapFreezeAction = "freeze" | "unfreeze";
type ManagedCode = "" | "04";

export type FreezeCandidate = SapMaterial &
  Readonly<{
    base: string;
    name: string;
    inventory: number;
    demand: number;
    days: number;
    target: number | null;
    targetDays: number | null;
    gap: number | null;
  }>;

export type FreezeSource = Readonly<{
  stockDate: string;
  candidates: readonly FreezeCandidate[];
}>;

export type SapStatusReceipt =
  | {
      kind: "updated" | "unchanged";
      material: SapMaterial;
      code: ManagedCode;
      frozenAt?: string;
    }
  | { kind: "blocked"; material: SapMaterial; code: string }
  | { kind: "failed"; material: SapMaterial; message: string };

type SapPort = {
  query(material: SapMaterial): Promise<unknown>;
  update(
    material: SapMaterial,
    expectedStatus: ManagedCode,
    nextStatus: ManagedCode,
  ): Promise<void | { kind: "rejected"; message: string }>;
};

type OwnedFreeze = Readonly<{ material: SapMaterial; frozenAt: string }>;
type FreezeRow = SapStatusReceipt | { kind: "pending"; material: SapMaterial };
type PendingWrite = Readonly<{
  material: SapMaterial;
  expected: ManagedCode;
  next: ManagedCode;
  startedAt: string;
}>;
export type FreezeBatch = Readonly<{
  day: string;
  source: FreezeSource;
  phase: "active" | "restoring";
  rows: readonly FreezeRow[];
  owned: readonly OwnedFreeze[];
  listed: readonly SapMaterial[];
  pendingWrite?: PendingWrite;
}>;

type FreezeStore = {
  read(): Promise<FreezeBatch | undefined>;
  save(batch: FreezeBatch): Promise<void>;
};

const plantCode = /^[A-Z0-9]{4}$/u;
const materialCode = /^[A-Z0-9_-]{1,40}$/u;
const restoreTime = "08:55";
const refreshTime = "09:10";
const keyOf = (material: SapMaterial) => `${material.plant}:${material.sku}`;
const sameMaterial = (a: SapMaterial, b: SapMaterial) => keyOf(a) === keyOf(b);
const identityOf = ({ plant, sku }: SapMaterial) => ({ plant, sku });

function validateMaterial(material: SapMaterial) {
  if (!plantCode.test(material.plant) || !materialCode.test(material.sku)) {
    throw new Error("SAP 工厂编号或产品编码无效");
  }
}

export function sapPlantStatusQuery(material: SapMaterial) {
  validateMaterial(material);
  return { IV_MATNR: material.sku, IV_WERKS: material.plant };
}

export function sapPlantStatusUpdate(material: SapMaterial, status: ManagedCode) {
  return { ...sapPlantStatusQuery(material), IV_MMSTA: status };
}

export function readSapPlantStatus(reply: unknown): string {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply)) {
    throw new Error("SAP 未返回可识别的物料状态");
  }
  if (!("EV_SUCCESS" in reply) || reply.EV_SUCCESS !== "S") {
    const message =
      "EV_MESSAGE" in reply && typeof reply.EV_MESSAGE === "string" ? reply.EV_MESSAGE.trim() : "";
    throw new Error(message || "SAP 物料状态查询失败");
  }
  if (!("EV_MMSTA" in reply) || typeof reply.EV_MMSTA !== "string") {
    throw new Error("SAP 未返回工厂物料状态码");
  }
  return reply.EV_MMSTA.trim();
}

const shanghai = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
  timeStyle: "short",
  hourCycle: "h23",
});

function unique<Material extends SapMaterial>(materials: readonly Material[]) {
  return [...new Map(materials.map((material) => [keyOf(material), material])).values()];
}

function failed(material: SapMaterial, error: unknown): SapStatusReceipt {
  return {
    kind: "failed",
    material,
    message: error instanceof Error ? error.message : "SAP 操作失败",
  };
}

export class SapMaterialFreeze {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly sap: SapPort;
  private readonly store: FreezeStore;
  private readonly now: () => Date;

  constructor(sap: SapPort, store: FreezeStore, now = () => new Date()) {
    this.sap = sap;
    this.store = store;
    this.now = now;
  }

  async snapshot() {
    const stored = await this.store.read();
    const batch = stored?.pendingWrite
      ? await this.run(async () => this.resumeWrite(await this.store.read()))
      : stored;
    if (!this.isReady(batch)) return { kind: "updating" as const };
    const listed = new Set(batch.listed.map(keyOf));
    const rows = new Map(batch.rows.map((row) => [keyOf(row.material), row]));
    const owned = new Map(batch.owned.map((entry) => [keyOf(entry.material), entry.frozenAt]));
    return {
      kind: "ready" as const,
      batchDay: batch.day,
      date: batch.source.stockDate,
      issueCount: batch.rows.filter((row) => row.kind === "failed").length,
      rows: batch.source.candidates
        .filter((candidate) => listed.has(keyOf(candidate)))
        .map((candidate) => {
          const key = keyOf(candidate);
          const receipt = rows.get(key);
          const sapState =
            receipt?.kind === "blocked"
              ? "restricted"
              : receipt?.kind === "updated" || receipt?.kind === "unchanged"
                ? receipt.code === "04"
                  ? "frozen"
                  : "unfrozen"
                : undefined;
          return {
            ...candidate,
            sapState,
            frozenAt: owned.get(key),
          };
        }),
    };
  }

  change({
    batchDay,
    action,
    items,
  }: {
    batchDay: string;
    action: SapFreezeAction;
    items: readonly SapMaterial[];
  }) {
    return this.run(async () => {
      let batch = await this.resumeWrite(await this.store.read());
      if (!this.isReady(batch)) throw new Error("数据更新中，请稍作等待");
      if (batch.day !== batchDay) throw new Error("冻结清单已换批，请刷新后重试");
      const results: SapStatusReceipt[] = [];
      const listed = new Set(batch.listed.map(keyOf));
      for (const material of unique(items).map(identityOf)) {
        if (batch.pendingWrite || !this.isReady(batch)) {
          results.push(failed(material, new Error("数据更新中，请稍作等待")));
          continue;
        }
        if (!listed.has(keyOf(material))) {
          results.push(failed(material, new Error("产品不在当前冻结清单")));
          continue;
        }
        const result = await this.changeOne(batch, action, material);
        batch = result.batch;
        results.push(result.receipt);
      }
      return results;
    });
  }

  runDaily(readSource: () => Promise<FreezeSource>) {
    return this.run(async () => {
      const { day, time } = this.businessTime();
      if (time < restoreTime) return;
      let batch = await this.resumeWrite(await this.store.read());
      if (batch?.pendingWrite) throw new Error("上一笔状态变更还在确认");
      if (batch && batch.day > day) return;

      if (batch && batch.day < day) {
        if (batch.phase !== "restoring") {
          batch = { ...batch, phase: "restoring" };
          await this.store.save(batch);
        }
        for (const { material } of batch.owned) {
          const restored = await this.changeOne(batch, "unfreeze", material);
          batch = restored.batch;
          if (batch.pendingWrite) break;
        }
        if (batch.owned.length || batch.pendingWrite)
          throw new Error("上一批冻结尚未还原，等待复核");
      }

      if (time < refreshTime) return batch;
      if (batch?.day !== day) {
        const source = await readSource();
        if (source.stockDate !== day) throw new Error("当天库存尚未生成");
        if (this.businessTime().day !== day) throw new Error("冻结清单更新已跨日，请重新执行");
        const candidates = unique(source.candidates).filter(
          ({ inventory, days, demand }) =>
            Number.isFinite(inventory) &&
            Number.isFinite(days) &&
            Number.isFinite(demand) &&
            demand > 0 &&
            days >= 14,
        );
        for (const candidate of candidates) validateMaterial(candidate);
        batch = {
          day,
          source: { stockDate: source.stockDate, candidates },
          phase: "active",
          rows: candidates.map((candidate) => ({
            kind: "pending",
            material: identityOf(candidate),
          })),
          owned: [],
          listed: [],
        };
        await this.store.save(batch);
      }
      for (const { kind, material } of batch.rows) {
        if (kind !== "pending") continue;
        if (this.businessTime().day !== day) throw new Error("冻结清单更新已跨日，请重新执行");
        const frozen = await this.changeOne(batch, "freeze", material);
        batch = frozen.batch;
        if (batch.pendingWrite) throw new Error("冻结结果尚未确认，等待复核");
      }
      return batch;
    });
  }

  private async changeOne(
    batch: FreezeBatch,
    action: SapFreezeAction,
    material: SapMaterial,
  ): Promise<{ batch: FreezeBatch; receipt: SapStatusReceipt }> {
    const next = action === "freeze" ? "04" : "";
    let current: string;
    try {
      validateMaterial(material);
      current = readSapPlantStatus(await this.sap.query(material));
    } catch (error) {
      return this.record(batch, failed(material, error));
    }
    if (current === next) return this.record(batch, { kind: "unchanged", material, code: next });
    if (current !== "" && current !== "04")
      return this.record(batch, { kind: "blocked", material, code: current });
    const pendingWrite: PendingWrite = {
      material,
      expected: current,
      next,
      startedAt: this.now().toISOString(),
    };
    const pendingBatch = { ...batch, pendingWrite };
    await this.store.save(pendingBatch);
    let update: Awaited<ReturnType<SapPort["update"]>>;
    try {
      update = await this.sap.update(material, current, next);
    } catch (error) {
      const resolved = await this.resumeWrite(pendingBatch);
      if (!resolved.pendingWrite)
        return { batch: resolved, receipt: this.lastReceipt(resolved, material) };
      return { batch: pendingBatch, receipt: failed(material, error) };
    }
    if (update?.kind === "rejected") {
      return this.record(
        { ...batch, pendingWrite: undefined },
        failed(material, new Error(update.message)),
      );
    }
    const resolved = await this.resumeWrite(pendingBatch);
    if (resolved.pendingWrite) {
      return {
        batch: pendingBatch,
        receipt: failed(material, new Error("状态变更尚未确认，请稍后刷新")),
      };
    }
    return { batch: resolved, receipt: this.lastReceipt(resolved, material) };
  }

  private lastReceipt(batch: FreezeBatch, material: SapMaterial): SapStatusReceipt {
    const receipt = batch.rows.find((row) => sameMaterial(row.material, material));
    if (!receipt || receipt.kind === "pending") throw new Error("冻结清单缺少物料回执");
    return receipt;
  }

  private async resumeWrite<Batch extends FreezeBatch | undefined>(
    batch: Batch,
  ): Promise<Batch | FreezeBatch> {
    const write = batch?.pendingWrite;
    if (!batch || !write) return batch;
    let current: string;
    try {
      current = readSapPlantStatus(await this.sap.query(write.material));
    } catch {
      return batch;
    }
    if (current === write.expected) return batch;
    const receipt: SapStatusReceipt =
      current === write.next
        ? {
            kind: "updated",
            material: write.material,
            code: write.next,
            ...(write.next === "04" && { frozenAt: write.startedAt }),
          }
        : { kind: "blocked", material: write.material, code: current };
    return (await this.record({ ...batch, pendingWrite: undefined }, receipt)).batch;
  }

  private async record(
    batch: FreezeBatch,
    receipt: SapStatusReceipt,
  ): Promise<{ batch: FreezeBatch; receipt: SapStatusReceipt }> {
    const { material } = receipt;
    let owned = batch.owned;
    let listed = batch.listed;
    if (receipt.kind === "blocked" || ("code" in receipt && receipt.code === "")) {
      owned = owned.filter((entry) => !sameMaterial(entry.material, material));
    } else if (
      receipt.kind === "updated" &&
      receipt.code === "04" &&
      receipt.frozenAt &&
      !owned.some((entry) => sameMaterial(entry.material, material))
    ) {
      owned = [...owned, { material, frozenAt: receipt.frozenAt }];
    }
    if (
      (receipt.kind === "updated" || receipt.kind === "unchanged") &&
      receipt.code === "04" &&
      !listed.some((entry) => sameMaterial(entry, material))
    ) {
      listed = [...listed, material];
    }
    const next = {
      ...batch,
      rows: batch.rows.map((row) =>
        sameMaterial(row.material, material) &&
        (row.kind === "pending" || receipt.kind !== "failed")
          ? receipt
          : row,
      ),
      owned,
      listed,
    };
    await this.store.save(next);
    return { batch: next, receipt };
  }

  private isReady(batch: FreezeBatch | undefined): batch is FreezeBatch {
    const { day, time } = this.businessTime();
    return (
      !!batch &&
      (batch.day === day || (batch.day < day && time < restoreTime)) &&
      batch.phase === "active" &&
      !batch.pendingWrite &&
      !batch.rows.some((row) => row.kind === "pending")
    );
  }

  private businessTime() {
    const [day, time] = shanghai.format(this.now()).split(" ");
    return { day, time };
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
}
