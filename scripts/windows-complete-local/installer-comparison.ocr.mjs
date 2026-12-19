import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { text } from "node:stream/consumers";

const require = createRequire(join(process.env.RUNNER_TEMP, "ocr/package.json"));
const { createWorker } = require("tesseract.js");
const root = join(process.env.RUNNER_TEMP, "ocr");
for (const code of ["chi_sim", "eng"]) {
  const { langPath } = require("@tesseract.js-data/" + code);
  const file = code + ".traineddata.gz";
  copyFileSync(join(langPath, "../4.0.0_best_int", file), join(root, file));
}
const worker = await createWorker("chi_sim+eng", 1, { cacheMethod: "none", langPath: root });
try {
  await worker.setParameters({ tessedit_pageseg_mode: "11" });
  const image = Buffer.from(await text(process.stdin), "base64");
  if (!image.length || image.length > 8000000) throw Error("NOTICE_IMAGE_INVALID");
  const { data } = await worker.recognize(image);
  process.stdout.write(data.text);
} finally {
  await worker.terminate();
}
