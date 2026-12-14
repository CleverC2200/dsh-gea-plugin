import { build } from "esbuild";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { workbenchOutput } from "./workbench-output.mjs";

export async function branchMigrationPage(t) {
  const root = resolve(import.meta.dirname, "../../../dsh-agent-workbench");
  const page = join(root, "business/inventory-fc");
  const ui = join(page, "source/inventory-light-plugins/src");
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [join(ui, "native/entry.tsx")],
    bundle: true,
    write: false,
    minify: true,
    outfile: "migration.js",
    jsx: "automatic",
    alias: {
      "@business-page": join(ui, "pages/fc.tsx"),
      "@business-style": join(ui, "dsh-ui/base.css"),
      "@": join(page, "source/fc/src"),
      "dsh-agent-manage/inventory-compute": resolve(
        root,
        "../dsh-agent-manage/src/inventory-compute",
      ),
      "node:crypto": join(root, "business/shared/browser-crypto.ts"),
      "node:fs": join(ui, "no-server.ts"),
      "node:path": join(ui, "no-server.ts"),
    },
    define: {
      PLUGIN_ID: '"fc"',
      PLUGIN_TITLE: '"分仓库存"',
      DSH_COLUMNAR_SQL: "false",
      DSH_GOVERNED_SQL: "false",
      "process.env": JSON.stringify({
        NEXT_PUBLIC_APP_MODE: "gea",
        WORKBENCH_SQL_MODE: "gea",
      }),
    },
    plugins: [
      {
        name: "branch-migration",
        setup(api) {
          api.onLoad({ filter: /sql\.config\.json$/ }, async ({ path }) => {
            const config = JSON.parse(await readFile(path, "utf8"));
            return { loader: "json", contents: JSON.stringify({ ...config, queries: {} }) };
          });
          api.onResolve({ filter: /^\.\.?\/engine$/ }, () => ({
            path: join(ui, "fc-engine.ts"),
          }));
          api.onResolve(
            {
              filter:
                /(^|\/)(database|business-database|gea-sql|planning-store|workbench-sql-client|workbench-sql-executor|gea-sql-client|dealer-direct-sql-client)(\.ts)?$/,
            },
            () => ({ path: join(ui, "data.ts") }),
          );
          api.onResolve({ filter: /^server-only$/ }, () => ({
            path: join(ui, "no-server.ts"),
          }));
        },
      },
    ],
  });
  const directory = await mkdtemp(join(tmpdir(), "branch-migration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(workbenchOutput("business/inventory-fc"), directory, {
    recursive: true,
    filter: (path) =>
      !["index.html", "build-inputs.json", "sql.config.json"].includes(basename(path)),
  });
  const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8"));
  delete manifest.sqlConfig;
  const css = outputFiles.find((f) => f.path.endsWith(".css")).text;
  const js = outputFiles.find((f) => f.path.endsWith(".js")).text;
  const theme = await readFile(join(root, "theme/tokens.css"), "utf8");
  const adapter = await readFile(join(page, "theme.css"), "utf8");
  await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
  await writeFile(
    join(directory, "index.html"),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>分仓库存</title><style>${css}\n${theme}\n${adapter}</style><body><main id="app"></main><script>${js.replace(/<\/script/gi, "<\\/script")}</script></body></html>`,
  );
  return directory;
}
