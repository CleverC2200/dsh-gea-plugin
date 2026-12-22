import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const { RUNNER_TEMP, GITHUB_SHA, GITHUB_RUN_ID, GEA_TRANSFER_KEY } = process.env;
if (
  !/^[a-f0-9]{64}$/.test(GEA_TRANSFER_KEY ?? "") ||
  !/^[a-f0-9]{40}$/.test(GITHUB_SHA ?? "") ||
  !/^[1-9][0-9]*$/.test(GITHUB_RUN_ID ?? "")
)
  throw Error("SIGNED_TRANSFER_INPUT_REQUIRED");
const key = Buffer.from(GEA_TRANSFER_KEY, "hex");
const context = Buffer.from(GITHUB_SHA + "/" + GITHUB_RUN_ID);
const archive = join(RUNNER_TEMP, "gea-updates.tar");
const encrypted = join(RUNNER_TEMP, "gea-updates.enc");
const nonceSize = 12;
const trailer = Buffer.alloc(nonceSize + 16);

if (process.argv[2] === "seal") {
  const nonce = randomBytes(nonceSize);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(context);
  await pipeline(createReadStream(archive), cipher, createWriteStream(encrypted, { flags: "wx" }));
  await appendFile(encrypted, Buffer.concat([nonce, cipher.getAuthTag()]));
  await rm(archive);
} else if (process.argv[2] === "open") {
  const file = await open(encrypted);
  let size;
  try {
    size = (await file.stat()).size - trailer.length;
    if (
      size <= 0 ||
      (await file.read(trailer, 0, trailer.length, size)).bytesRead !== trailer.length
    )
      throw Error("SIGNED_TRANSFER_TRUNCATED");
  } finally {
    await file.close();
  }
  const decipher = createDecipheriv("aes-256-gcm", key, trailer.subarray(0, nonceSize));
  decipher.setAAD(context);
  decipher.setAuthTag(trailer.subarray(nonceSize));
  const output = await open(archive, "wx");
  try {
    await pipeline(
      createReadStream(encrypted, { end: size - 1 }),
      decipher,
      output.createWriteStream(),
    );
  } catch (error) {
    await output.close();
    await rm(archive, { force: true });
    throw error;
  }
} else throw Error("INVALID_TRANSFER_MODE");
