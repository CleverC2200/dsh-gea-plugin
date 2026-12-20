import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function ready(samples, run, sha) {
  if (samples.length !== 12 || !samples[0].boot || !samples[0].worker) return false;
  const start = samples[0];
  for (const [i, s] of samples.entries()) {
    if (
      s.index !== i ||
      s.run !== run ||
      s.sha !== sha ||
      s.boot !== start.boot ||
      s.worker !== start.worker ||
      s.resets !== 0 ||
      !s.storage ||
      s.probes !== 3
    )
      return false;
    if (!Number.isSafeInteger(s.uptime) || (i > 0 && s.uptime <= samples[i - 1].uptime))
      return false;
    if (i === 0) {
      if (s.defense || s.drivers.length || !s.https) return false;
    } else if (!s.defense || s.guardVersion !== "14.0.1.1410" || !s.drivers.includes("360FsFlt"))
      return false;
  }
  const last = samples.at(-1);
  return (
    last.uptime - samples[1].uptime >= 300000 &&
    samples
      .slice(-3)
      .every((s) => s.https && JSON.stringify(s.drivers) === JSON.stringify(last.drivers))
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const samples = Array.from({ length: 12 }, (_, i) =>
    JSON.parse(readFileSync("health-" + i + ".json", "utf8").replace(/^\uFEFF/, "")),
  );
  if (!ready(samples, process.env.GITHUB_RUN_ID, process.env.GITHUB_SHA))
    throw Error("Windows protection baseline not qualified");
  console.log("Verified stable defense for", samples.at(-1).uptime - samples[1].uptime, "ms");
}
