import { generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const tmp = (file) => join(process.env.RUNNER_TEMP, file);
const action = process.argv[2];
if (action === "generate") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  writeFileSync(tmp("private.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), {
    flag: "wx",
    mode: 0o600,
  });
  writeFileSync(tmp("public.pem"), publicKey.export({ type: "spki", format: "pem" }), {
    flag: "wx",
  });
} else {
  if (action === "seal") {
    const key = randomBytes(32);
    writeFileSync(
      tmp("key.bin"),
      publicEncrypt({ key: readFileSync(tmp("public.pem")), oaepHash: "sha256" }, key),
    );
    process.env.GEA_TRANSFER_KEY = key.toString("hex");
  } else if (action === "open") {
    process.env.GEA_TRANSFER_KEY = privateDecrypt(
      { key: readFileSync(tmp("private.pem")), oaepHash: "sha256" },
      readFileSync(tmp("key.bin")),
    ).toString("hex");
  } else throw Error("Unexpected phase");
  await import("../360-transfer.mjs");
}
