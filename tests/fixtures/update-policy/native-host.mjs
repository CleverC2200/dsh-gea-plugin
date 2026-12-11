import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHost } from "../plugin-updates/installed-runtime.mjs";
import { CompanyInstallation } from "../../../desktop/company-installation.mjs";
import { companyPackageNames } from "../../../src/shared/plugin-release.mjs";
const input = JSON.parse(await readFile(process.env.GEA_POLICY_NATIVE_INPUT, "utf8"));
let locked = false;
const objects = new Map(input.objects.map(([url, bytes]) => [url, Buffer.from(bytes, "base64")]));
globalThis.fetch = async (url) => {
  if (String(url).startsWith("https://synear-gea.oss-cn-hangzhou.aliyuncs.com/update-policy/"))
    return new Response(await readFile(input.policyFile));
  if (!objects.has(String(url))) throw Error("UNEXPECTED_NATIVE_NETWORK: " + url);
  return new Response(objects.get(String(url)));
};
const installation = new CompanyInstallation(input.profile.dir, input.proof.head);
await installation.beginBoot();
const host = await createHost(input);
const { mountUpdatePolicy } = await import(pathToFileURL(input.subject));
const policy = mountUpdatePolicy(host.ctx, input.deployment.runtimeDir, "test");
const server = createServer(async (request, response) => {
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(request.url, origin);
    if (url.pathname === "/native-lock") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      locked = Buffer.concat(chunks).toString() === "lock";
      return response.end(JSON.stringify(false));
    }
    if (url.pathname === "/native-stop") {
      policy.dispose();
      await host.ctx.fiber.dispose();
      response.end(JSON.stringify(true));
      server.close(() => process.exit(0));
      return;
    }
    if (url.pathname === "/boot")
      return response.end(JSON.stringify(host.ctx.clientModules.graph()));
    if (url.pathname === "/module") {
      const name = url.searchParams.get("name");
      if (name !== "core" && !companyPackageNames.includes(name))
        throw Error("UNKNOWN_NATIVE_MODULE");
      const path =
        name === "core"
          ? join(input.proof.root, "dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js")
          : join(input.profile.dir, "node_modules", name, "lib/client.js");
      response.setHeader("Content-Type", "text/javascript");
      return response.end(await readFile(path));
    }
    if (url.pathname === "/app.js") {
      response.setHeader("Content-Type", "text/javascript");
      return response.end(await readFile(input.clientFile));
    }
    if (url.pathname === "/business-execute") {
      try {
        if (locked) throw Error("UPDATE_RUNNING");
        await policy.check();
        response.end(JSON.stringify({ allowed: true }));
      } catch (error) {
        response.statusCode = 409;
        response.end(JSON.stringify({ allowed: false, error: error.message }));
      }
      return;
    }
    const handler = host.handlers.get(url.pathname);
    if (handler) {
      const bytes = [];
      for await (const chunk of request) bytes.push(chunk);
      const result = await handler(
        new Request(url, {
          method: request.method,
          ...(bytes.length ? { body: Buffer.concat(bytes) } : {}),
        }),
      );
      response.statusCode = result.status;
      result.headers.forEach((value, name) => response.setHeader(name, value));
      response.end(Buffer.from(await result.arrayBuffer()));
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    const css =
      (await readFile(input.cssFile, "utf8")) + (await readFile(input.fixtureCssFile, "utf8"));
    response.end(
      `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
    );
  } catch (error) {
    response.statusCode = 500;
    response.end(String(error.stack));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
await writeFile(
  input.hostReadyFile,
  JSON.stringify({ pid: process.pid, port: server.address().port }),
);
