import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gzipSync,
  gunzipSync,
} from "node:zlib";

type Payload = Record<string, unknown>;
const marker = "warningDetailsGzipV1";
const roleMarker = "warningRoleBrotliV1";
const maxBytes = 4 * 1024 * 1024;
const runFields = ["response", "prompt", "context", "notificationRouting", "roleResult"];
const roleFields = [...runFields, "metrics", "delivery"];
const fields = (table: string) =>
  table === "warning_events"
    ? ["notifications", "history"]
    : table === "detection_runs"
      ? runFields
      : [];

const wireBytes = (payload: string) => Buffer.byteLength(JSON.stringify(payload));

export function encodeWarningRecord(
  table: string,
  row: Payload,
  serialize: (value: unknown) => string,
) {
  const role = table === "detection_runs" && row.kind === "role";
  const keys = fields(table);
  if (Object.hasOwn(row, marker) || Object.hasOwn(row, roleMarker))
    throw Error("WARNING_RECORD_RESERVED_FIELD");
  const plain = serialize(row);
  if (!keys.length || wireBytes(plain) <= 28000) return plain;
  if (role && Array.isArray(row.metrics) && row.metrics.length > 5)
    return compress(row, roleFields, serialize, true, plain);
  const legacy = compress(row, keys, serialize, false, plain);
  if (role && wireBytes(legacy) > 28000) return compress(row, roleFields, serialize, true, legacy);
  return legacy;
}

function compress(
  row: Payload,
  keys: string[],
  serialize: (value: unknown) => string,
  role: boolean,
  fallback: string,
) {
  const header = { ...row };
  const details: Payload = {};
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    details[key] = row[key];
    delete header[key];
  }
  const content = serialize(details);
  if (Buffer.byteLength(content) > maxBytes) throw Error("预警明细超出单条记录容量，未保存");
  const compressed = role
    ? brotliCompressSync(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
    : gzipSync(content);
  const packed = serialize({
    ...header,
    [role ? roleMarker : marker]: compressed.toString("base64"),
  });
  return wireBytes(packed) < wireBytes(fallback) ? packed : fallback;
}

function unpack(packed: unknown, role: boolean): Payload {
  try {
    if (typeof packed !== "string" || packed.length > 4 * Math.ceil(maxBytes / 3)) throw Error();
    const input = Buffer.from(packed, "base64");
    if (input.toString("base64") !== packed) throw Error();
    const decompress = role ? brotliDecompressSync : gunzipSync;
    const decoded = decompress(input, { maxOutputLength: maxBytes, info: true });
    if (
      !("engine" in decoded) ||
      !decoded.engine ||
      typeof decoded.engine !== "object" ||
      !("bytesWritten" in decoded.engine) ||
      decoded.engine.bytesWritten !== input.length ||
      !Buffer.isBuffer(decoded.buffer)
    )
      throw Error();
    const details = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded.buffer));
    if (!details || typeof details !== "object" || Array.isArray(details)) throw Error();
    return details;
  } catch {
    throw Error("WARNING_RECORD_INVALID");
  }
}

export function decodeWarningRecord(table: string, row: Payload) {
  const role = Object.hasOwn(row, roleMarker);
  const legacy = Object.hasOwn(row, marker);
  if (!role && !legacy) return row;
  if (role && (legacy || table !== "detection_runs" || row.kind !== "role"))
    throw Error("WARNING_RECORD_INVALID");
  const keys = role ? roleFields : fields(table);
  if (!keys.length) throw Error("WARNING_RECORD_INVALID");
  const { [role ? roleMarker : marker]: packed, ...header } = row;
  const details = unpack(packed, role);
  if (Object.keys(details).some((key) => !keys.includes(key) || Object.hasOwn(header, key)))
    throw Error("WARNING_RECORD_INVALID");
  return { ...header, ...details } as Payload;
}
