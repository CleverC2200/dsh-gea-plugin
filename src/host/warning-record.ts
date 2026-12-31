import { gzipSync, gunzipSync } from "node:zlib";

type Payload = Record<string, unknown>;
const marker = "warningDetailsGzipV1";
const maxBytes = 4 * 1024 * 1024;
const fields = (table: string) =>
  table === "warning_events"
    ? ["notifications", "history"]
    : table === "detection_runs"
      ? ["response", "prompt", "context", "notificationRouting", "roleResult"]
      : [];

export function encodeWarningRecord(
  table: string,
  row: Payload,
  serialize: (value: unknown) => string,
) {
  const keys = fields(table);
  if (Object.hasOwn(row, marker)) throw Error("WARNING_RECORD_RESERVED_FIELD");
  const plain = serialize(row);
  if (!keys.length || Buffer.byteLength(JSON.stringify(plain)) <= 28000) return plain;
  const header = { ...row };
  const details: Payload = {};
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    details[key] = row[key];
    delete header[key];
  }
  const content = serialize(details);
  if (Buffer.byteLength(content) > maxBytes) throw Error("预警明细超出单条记录容量，未保存");
  const packed = serialize({ ...header, [marker]: gzipSync(content).toString("base64") });
  return Buffer.byteLength(packed) < Buffer.byteLength(plain) ? packed : plain;
}

export function decodeWarningRecord(table: string, row: Payload) {
  if (!Object.hasOwn(row, marker)) return row;
  const { [marker]: packed, ...header } = row;
  const keys = fields(table);
  if (typeof packed !== "string" || !keys.length) throw Error("WARNING_RECORD_INVALID");
  const details = JSON.parse(
    gunzipSync(Buffer.from(packed, "base64"), { maxOutputLength: maxBytes }).toString("utf8"),
  );
  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details) ||
    Object.keys(details).some((key) => !keys.includes(key) || Object.hasOwn(header, key))
  )
    throw Error("WARNING_RECORD_INVALID");
  return { ...header, ...details } as Payload;
}
