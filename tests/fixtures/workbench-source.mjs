import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
export const workbenchRoot = resolve(
  process.env.DSH_TEST_WORKBENCH ?? resolve(root, "../dsh-agent-workbench"),
);
const sources = new Map(
  Object.entries({
    "sales-plan": "src/sales-plan.ts",
    "page-interaction/payload-budget": "src/page-interaction/shared/payload-budget.ts",
    "page-interaction/reference": "src/page-interaction/reference.ts",
    notifications: "src/shared/notifications.ts",
    "configured-query": "business/shared/configured-query-client.mjs",
    "configured-facts": "business/shared/configured-facts.ts",
  }).map(([name, file]) => [
    "@cleverc2200/dsh-agent-workbench/" + name,
    pathToFileURL(resolve(workbenchRoot, file)).href,
  ]),
);
const entries = new Set(sources.values());
const callers = ["src", "tests", ".runtime"].map(
  (dir) => pathToFileURL(resolve(root, dir)).href + "/",
);

registerHooks({
  resolve(specifier, context, next) {
    const url = sources.get(specifier);
    if (
      url &&
      callers.some((prefix) => context.parentURL?.startsWith(prefix)) &&
      !context.parentURL.includes("/node_modules/")
    )
      return { url, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!entries.has(url) || !url.endsWith(".ts")) return next(url, context);
    const { outputFiles } = require("esbuild").buildSync({
      entryPoints: [fileURLToPath(url)],
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      nodePaths: [resolve(root, "node_modules")],
    });
    return { format: "module", source: outputFiles[0].text, shortCircuit: true };
  },
});
