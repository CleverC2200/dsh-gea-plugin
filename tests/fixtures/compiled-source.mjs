import { build, transform } from "esbuild";
import { mkdtemp, readFile, realpath, symlink, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function compiledSource(t, { contents, source, dependencies, url, parent }) {
  const directory = await mkdtemp(join(parent, "compiled-source-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(await realpath(dependencies), join(directory, "node_modules"), "dir");
  const result = await build({
    stdin: { contents, resolveDir: source },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    plugins: [
      {
        name: "source-module-url",
        setup(builder) {
          builder.onLoad({ filter: /\.[cm]?[jt]sx?$/, namespace: "file" }, async ({ path }) => {
            const text = await readFile(path, "utf8");
            if (!text.includes("import.meta.url")) return;
            const loader = path.match(/([jt]sx?)$/)[1];
            const result = await transform(text, {
              loader,
              sourcefile: path,
              define: { "import.meta.url": JSON.stringify(pathToFileURL(path).href) },
            });
            return { contents: result.code, loader: "js" };
          });
        },
      },
    ],
    define: { "import.meta.url": JSON.stringify(pathToFileURL(url).href) },
  });
  const output = join(directory, "source.mjs");
  await writeFile(output, result.outputFiles[0].text);
  return import(pathToFileURL(output).href);
}
