export type SapMaterial = Readonly<{ plant: string; sku: string }>;
export type SapFreezeAction = "freeze" | "unfreeze";
type ManagedCode = "" | "04";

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
  ): Promise<void>;
};

type OwnedFreeze = Readonly<{ material: SapMaterial; frozenAt: string }>;
type FreezeBatch = Readonly<{
  day: string;
  rows: readonly (
    | SapStatusReceipt
    | { kind: "pending"; material: SapMaterial }
  )[];
  owned: readonly OwnedFreeze[];
  listed: readonly SapMaterial[];
}>;

type FreezeStore = {
  read(): Promise<FreezeBatch | undefined>;
  save(batch: FreezeBatch): Promise<void>;
};

const plantCode = /^[A-Z0-9]{4}$/u;
const materialCode = /^[A-Z0-9_-]{1,40}$/u;
const sameMaterial = (a: SapMaterial, b: SapMaterial) =>
  a.plant === b.plant && a.sku === b.sku;
const keyOf = (material: SapMaterial) => `${material.plant}:${material.sku}`;

function validateMaterial(material: SapMaterial) {
  if (!plantCode.test(material.plant) || !materialCode.test(material.sku)) {
    throw new Error("SAP 工厂编号或产品编码无效");
  }
}

export function sapPlantStatusQuery(material: SapMaterial) {
  validateMaterial(material);
  return { IV_MATNR: material.sku, IV_WERKS: material.plant };
}

export function sapPlantStatusUpdate(
  material: SapMaterial,
  status: ManagedCode,
) {
  return { ...sapPlantStatusQuery(material), IV_MMSTA: status };
}

export function readSapPlantStatus(reply: unknown): string {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply)) {
    throw new Error("SAP 未返回可识别的物料状态");
  }
  if (!("EV_SUCCESS" in reply) || reply.EV_SUCCESS !== "S") {
    const message =
      "EV_MESSAGE" in reply && typeof reply.EV_MESSAGE === "string"
        ? reply.EV_MESSAGE.trim()
        : "";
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
    const batch = await this.store.read();
    if (!this.isReady(batch)) return { kind: "updating" as const };
    const listed = new Set(batch.listed.map(keyOf));
    return {
      kind: "ready" as const,
      day: batch.day,
      rows: batch.rows.filter((row) => listed.has(keyOf(row.material))),
    };
  }

  change(action: SapFreezeAction, materials: readonly SapMaterial[]) {
    return this.run(async () => {
      let batch = await this.store.read();
      if (!this.isReady(batch)) {
        throw new Error("数据更新中，请稍作等待");
      }
      const results: SapStatusReceipt[] = [];
      const listed = new Set(batch.listed.map(keyOf));
      for (const material of this.unique(materials)) {
        if (!listed.has(keyOf(material))) {
          results.push({
            kind: "failed",
            material,
            message: "产品不在当前冻结清单",
          });
          continue;
        }
        const result = await this.changeOne(action, material);
        batch = await this.saveResult(batch, result);
        results.push(result);
      }
      return results;
    });
  }

  restorePrevious() {
    return this.run(async () => {
      const batch = await this.store.read();
      const { day, time } = this.businessTime();
      if (!batch || batch.day >= day || time >= "09:00") return [];
      return this.restore(batch);
    });
  }

  refresh(readCandidates: () => Promise<readonly SapMaterial[]>) {
    return this.run(async () => {
      const { day, time } = this.businessTime();
      let batch = await this.store.read();
      if (time < "09:10" || (batch && batch.day > day)) return batch;
      if (!batch || batch.day !== day) {
        if (batch?.owned.length) {
          await this.restore(batch);
          if ((await this.store.read())?.owned.length)
            throw new Error("上一批冻结尚未还原，等待复核");
        }
        const materials = this.unique(await readCandidates());
        for (const material of materials) validateMaterial(material);
        batch = {
          day,
          rows: materials.map((material) => ({ kind: "pending", material })),
          owned: [],
          listed: [],
        };
        await this.store.save(batch);
      }
      for (const { kind, material } of batch.rows) {
        if (kind !== "pending") continue;
        batch = await this.saveResult(
          batch,
          await this.changeOne("freeze", material),
        );
      }
      return batch;
    });
  }

  private async restore(original: FreezeBatch) {
    let batch = original;
    const results: SapStatusReceipt[] = [];
    for (const { material } of original.owned) {
      const result = await this.changeOne("unfreeze", material);
      batch = await this.saveResult(batch, result);
      results.push(result);
    }
    return results;
  }

  private async changeOne(
    action: SapFreezeAction,
    material: SapMaterial,
  ): Promise<SapStatusReceipt> {
    try {
      validateMaterial(material);
      const next = action === "freeze" ? "04" : "";
      const current = readSapPlantStatus(await this.sap.query(material));
      if (current === next) return { kind: "unchanged", material, code: next };
      if (current !== "" && current !== "04")
        return { kind: "blocked", material, code: current };
      await this.sap.update(material, current, next);
      const updated = readSapPlantStatus(await this.sap.query(material));
      if (updated !== next) throw new Error("SAP 状态回读与目标不一致");
      return {
        kind: "updated",
        material,
        code: next,
        ...(next === "04" && { frozenAt: this.now().toISOString() }),
      };
    } catch (error) {
      return {
        kind: "failed",
        material,
        message: error instanceof Error ? error.message : "SAP 操作失败",
      };
    }
  }

  private async saveResult(
    batch: FreezeBatch,
    result: SapStatusReceipt,
  ): Promise<FreezeBatch> {
    let owned = [...batch.owned];
    const listed = [...batch.listed];
    if (
      result.kind === "blocked" ||
      (result.kind !== "failed" && result.code === "")
    ) {
      owned = owned.filter(
        (item) => !sameMaterial(item.material, result.material),
      );
    } else if (
      result.kind === "updated" &&
      !owned.some((item) => sameMaterial(item.material, result.material))
    ) {
      owned.push({
        material: result.material,
        frozenAt: result.frozenAt ?? this.now().toISOString(),
      });
    }
    if (
      (result.kind === "updated" || result.kind === "unchanged") &&
      result.code === "04" &&
      !listed.some((material) => sameMaterial(material, result.material))
    ) {
      listed.push(result.material);
    }
    const next = {
      ...batch,
      rows: batch.rows.map((row) =>
        sameMaterial(row.material, result.material) ? result : row,
      ),
      owned,
      listed,
    };
    await this.store.save(next);
    return next;
  }

  private unique(materials: readonly SapMaterial[]) {
    return [
      ...new Map(
        materials.map((material) => [keyOf(material), material]),
      ).values(),
    ];
  }

  private isReady(batch: FreezeBatch | undefined): batch is FreezeBatch {
    const { day, time } = this.businessTime();
    return (
      !!batch &&
      batch.day === day &&
      time >= "09:10" &&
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
