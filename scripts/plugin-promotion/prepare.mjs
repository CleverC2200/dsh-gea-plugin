import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const paths = {
  "@deepseek-ai/dsh-plugin-manager/operations":
    "@deepseek-ai/dsh-plugin-manager/lib/types/operations.js",
  "@deepseek-ai/dsh-plugin-manager/registry":
    "@deepseek-ai/dsh-plugin-manager/lib/types/registry.js",
};
await build({
  stdin: {
    contents:
      [
        "plugin-update-controller",
        "plugin-release-source",
        "plugin-update-priority",
        "plugin-update-windows",
        "test-plugin-distribution",
        "test-plugin-installation",
        "plugin-update-core",
      ]
        .map((name) => 'export * from "./src/host/' + name + '.ts"')
        .join("\n") + '\nexport * from "./desktop/company-installation.mjs"',
    resolveDir: process.env.G,
    loader: "ts",
  },
  platform: "node",
  format: "esm",
  bundle: true,
  packages: "external",
  outfile: join(import.meta.dirname, "subject.mjs"),
  plugins: [
    {
      name: "runtime",
      setup(b) {
        b.onResolve({ filter: /^@deepseek-ai\// }, (a) => ({
          path: pathToFileURL(
            join(
              process.env.RES,
              "app.asar/dsh/node_modules",
              paths[a.path] ?? a.path + "/lib/index.js",
            ),
          ).href,
          external: true,
        }));
      },
    },
  ],
});
