import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Context } from "@deepseek-ai/cordis";
import { fileURLToPath } from "node:url";
import type { Business } from "./business.ts";
import { AGED_INVENTORY_AGENT_CODE } from "./aged-openbkn-contract.ts";
import { openGatewayMcp } from "./gateway-mcp-client.ts";
import { assertBusinessResourceAvailable } from "./business-identity.ts";
import { defineTool } from "@deepseek-ai/dsh-tools";

const reportMethods = ["bkn_start_interaction", "run_cypher", "bkn_finish_interaction"] as const;
async function reportGateway(ctx: Context, business: Business, signal: AbortSignal) {
  await assertBusinessResourceAvailable(ctx, AGED_INVENTORY_AGENT_CODE, signal);
  const transport = await business.openMcpConnection(
    { consumerType: "AGENT", consumerCode: AGED_INVENTORY_AGENT_CODE },
    signal,
  );
  const client = await openGatewayMcp(transport, signal, [...reportMethods, "get_object_types"]);
  const missing = reportMethods.filter(
    (name) => !client.tools().some((tool) => tool.name === name),
  );
  if (missing.length)
    throw Error(
      "GEA_AGED_REPORT_TOOLS_MISSING: 正式或测试环境当前授权缺少 " +
        missing.join("、") +
        "，请核对 OpenBKN 发布、治理和授权。",
    );
  return client;
}
const branches = ["inventory", "sales", "product", "base", "warehouse"] as const;
const nameFor = (branch: string) =>
  branch === "inventory" ? "gea_aged_prepare_report" : "gea_aged_" + branch + "_evidence";
export const evidenceTools = [...branches.map(nameFor), "gea_aged_finish_report"];
const active = new Set<string>();

function mcpJson(value: unknown) {
  const outer = value as { structuredContent?: object; content?: { text?: string }[] };
  return outer.structuredContent ?? JSON.parse(outer.content?.[0]?.text ?? "{}");
}

async function confined(root: string, path: string | undefined) {
  if (!path || !isAbsolute(path)) throw Error("需要绝对路径");
  const actual = await realpath(path);
  const rel = relative(root, actual);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw Error("路径超出本次工作区");
  return actual;
}

function reportFiles(business: Business) {
  const skills = fileURLToPath(
    new URL(
      "./business-resources/aged-inventory/skills/",
      import.meta.resolve("dsh-agent-manage/package.json"),
    ),
  );
  const cache = join(business.config.runtimeDir, "aged-report");
  const worker = join(skills, "aged-inventory-sales", "scripts", "bulk_sales.py");
  const r05 = join(skills, "aged-inventory-analysis", "scripts", "r05_query.py");
  const renderer = join(skills, "aged-inventory-report", "scripts", "generate-report.mjs");

  return { worker, r05, renderer, cache };
}

export function registerAgedSalesTool(ctx: Context, business: Business) {
  const configured = process.env.GEA_AGED_SALES_PYTHON;
  const python =
    configured && isAbsolute(configured)
      ? configured
      : process.platform === "win32"
        ? "python.exe"
        : "python3";
  for (const branch of branches)
    ctx.effect(() =>
      ctx.tools.register(
        defineTool({
          name: nameFor(branch),
          description:
            branch === "inventory"
              ? "用快照日期创建本轮库存、独立对账并返回四分支参数。"
              : `按本轮已对账库存进行 ${branch} 分支批量取证，使用 GEA 网关授权的 OpenBKN，返回回执路径及耗时。`,
          parameters: {
            snapshot: {
              type: "string",
              ...(branch === "inventory" ? { required: true as const } : {}),
              description: "准备报告所需 YYYY-MM-DD 日期",
            },
            inventory: {
              type: "string",
              ...(branch !== "inventory" ? { required: true as const } : {}),
              description: "总控已对账库存 JSON 绝对路径",
            },
            inputHash: {
              type: "string",
              ...(branch !== "inventory" ? { required: true as const } : {}),
              description: "总控计划给出的库存 SHA-256",
            },
            receiptDirectory: {
              type: "string",
              ...(branch !== "inventory" ? { required: true as const } : {}),
              description: "总控创建的分支回执目录绝对路径",
            },
            options: { type: "string", description: "可选，本轮已核实的业务参数 JSON 绝对路径" },
          },
          output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }],
          },
          timeoutMs: 30 * 60_000,
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            const agent = exec.agent;
            const cwd = agent?.session.header.cwd;
            if (
              !agent ||
              !cwd ||
              ctx.sessionProjections.stateOf(agent.session, "agentPreset") !==
                AGED_INVENTORY_AGENT_CODE
            )
              throw Error("GEA_AGED_INVENTORY_PRESET_REQUIRED");
            const gateway = await reportGateway(ctx, business, exec.signal);
            const { worker, r05, cache } = reportFiles(business);
            const workspace = await realpath(cwd);
            const prepare = branch === "inventory";
            const snapshot = args.snapshot ?? "";
            if (prepare && !/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) throw Error("需要完整快照日期");
            const destination = prepare
              ? join(workspace, "aged-" + snapshot + "-" + randomUUID())
              : await confined(workspace, args.receiptDirectory);
            if (prepare) await mkdir(destination);
            const raw = prepare
              ? Buffer.from(snapshot)
              : await readFile(await confined(workspace, args.inventory));
            const digest = createHash("sha256").update(raw).digest("hex");
            if (!prepare && digest !== args.inputHash) throw Error("库存输入与总控计划不符");
            const optionBytes = args.options
              ? await readFile(await confined(workspace, args.options))
              : undefined;
            const started = Date.now();
            const dispatch = async (
              tool: (typeof reportMethods)[number] | "get_object_types",
              params: Record<string, unknown>,
            ) => {
              exec.signal.throwIfAborted();
              if (
                ctx.sessionProjections.stateOf(agent.session, "agentPreset") !==
                AGED_INVENTORY_AGENT_CODE
              )
                throw Error("GEA_OPENBKN_SESSION_CHANGED");
              const value = JSON.parse(await gateway.call(tool, params, exec.signal));
              exec.signal.throwIfAborted();
              const payload = mcpJson(value);
              if (value.isError || payload?.success === false || payload?.error) {
                const failure = payload?.error ?? payload;
                throw Error(
                  [failure?.code ?? "GEA_AGED_MCP_ERROR", failure?.message, failure?.auditId]
                    .filter(Boolean)
                    .join(" "),
                );
              }
              return value;
            };
            const missingInventoryFields = async (
              context: Record<string, string>,
              query: string,
            ) => {
              if (!gateway.tools().some((t) => t.name === "get_object_types")) return [];
              const describe = async (args: Record<string, unknown>) =>
                mcpJson(
                  await dispatch("get_object_types", {
                    kn_id: "aged_product_handsmade",
                    bkn_context: context,
                    response_format: "json",
                    ...args,
                  }),
                ).object_types as {
                  id: string;
                  name: string;
                  data_properties?: { name: string }[];
                }[];
              const inventory = (await describe({ limit: 200 })).find((t) => t.name === "库存记录");
              if (!inventory?.id) return [];
              const fields = (await describe({ ids: [inventory.id] })).find(
                (t) => t.id === inventory.id,
              )?.data_properties;
              if (!fields?.length) return [];
              const available = new Set(fields.map((field) => field.name));
              const required = new Set(
                Array.from(query.matchAll(/\bk\.(\w+)/g), (match) => match[1]),
              );
              return [...required].filter((name) => !available.has(name));
            };
            const finish = async (id: string, ok: boolean) =>
              dispatch("bkn_finish_interaction", {
                interaction_id: id,
                outcome: ok ? "completed" : "failed",
                ...(ok ? { answer: "本轮大日期取证完成" } : { reason: "本轮大日期取证未完成" }),
              });
            const start = async () => {
              const value = mcpJson(
                await dispatch("bkn_start_interaction", {
                  agent_name: "aged-inventory-" + branch,
                  question: "大日期库存批量只读取证 " + branch,
                  conversation_mode: "new",
                }),
              );
              if (!value.interaction_id || !value.conversation_id)
                throw Error("BKN 未返回会话标识");
              const owner = value.owner;
              const identity =
                owner?.application_principal_id && owner?.effective_subject_id
                  ? [
                      owner.application_principal_id,
                      owner.effective_subject_type,
                      owner.effective_subject_id,
                    ]
                  : [agent.id];
              return {
                context: {
                  interaction_id: value.interaction_id,
                  conversation_id: value.conversation_id,
                },
                identity,
              };
            };
            const initial = await start();
            const cacheKey = createHash("sha256")
              .update(
                JSON.stringify(
                  branch === "sales"
                    ? [initial.identity, destination, args.inputHash]
                    : [initial.identity, destination, args.inputHash, branch, "v1"],
                ),
              )
              .update(optionBytes ?? "")
              .digest("hex");
            if (active.has(cacheKey)) {
              await finish(initial.context.interaction_id, false).catch(() => {});
              throw Error("同一分支取证任务正在运行");
            }
            let context = initial.context;
            let completed = false;
            active.add(cacheKey);
            let calls = 0;
            let queryMs = 0;
            try {
              const run = join(cache, cacheKey);
              await mkdir(run, { recursive: true });
              await rm(join(run, "failures.json"), { force: true });
              const stagedInput = join(run, "inventory.json");
              await writeFile(stagedInput, raw);
              const argv = prepare
                ? [
                    "-B",
                    "-X",
                    "utf8",
                    join(dirname(r05), "snapshot.py"),
                    "--dsh-host",
                    snapshot,
                    stagedInput,
                  ]
                : branch === "sales"
                  ? ["-B", "-X", "utf8", worker, "--dsh-host", stagedInput, r05, run]
                  : [
                      "-B",
                      "-X",
                      "utf8",
                      join(dirname(r05), "grouped_query.py"),
                      "--dsh-host",
                      branch,
                      stagedInput,
                      run,
                    ];
              if (optionBytes && !prepare) {
                const stagedOptions = join(run, "options.json");
                await writeFile(stagedOptions, optionBytes);
                argv.push("--options", stagedOptions);
              }
              const child = spawn(python, argv, {
                cwd: run,
                windowsHide: true,
                signal: exec.signal,
              });
              const exited = new Promise<number>((resolve, reject) => {
                child.once("error", (error: NodeJS.ErrnoException) =>
                  reject(
                    error.code === "ENOENT"
                      ? Error(
                          "未找到大日期报告所需的 Python 3，请检查安装或 GEA_AGED_SALES_PYTHON 路径。",
                        )
                      : error,
                  ),
                );
                child.once("close", (code) => resolve(code ?? -1));
              });
              void exited.catch(() => {});
              child.stdin.on("error", () => {});
              let detail = "";
              child.stderr.setEncoding("utf8").on("data", (value) => {
                detail = (detail + value).slice(-1000);
              });

              const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
              try {
                for await (const line of lines) {
                  exec.signal.throwIfAborted();
                  const request = JSON.parse(line);
                  if (
                    request.kn_id !== "aged_product_handsmade" ||
                    request.response_format !== "json" ||
                    typeof request.query !== "string" ||
                    !request.query.startsWith("MATCH (")
                  )
                    throw Error("取证工作程序发出了不受支持的查询");
                  const query = async () => {
                    const then = Date.now();
                    calls++;
                    try {
                      const value = await dispatch("run_cypher", {
                        ...request,
                        bkn_context: context,
                      });
                      return value;
                    } finally {
                      queryMs += Date.now() - then;
                    }
                  };
                  let reply;
                  try {
                    try {
                      reply = { result: await query() };
                    } catch (error) {
                      if (
                        !/interaction_terminal|interaction is not active|timeout|timed out/i.test(
                          String(error),
                        )
                      )
                        throw error;
                      await finish(context.interaction_id, false).catch(() => {});
                      const resumed = await start();
                      if (JSON.stringify(resumed.identity) !== JSON.stringify(initial.identity))
                        throw Error("BKN 授权身份已变更");
                      context = resumed.context;
                      reply = { result: await query() };
                    }
                  } catch (error) {
                    if (prepare) {
                      child.kill();
                      if (
                        error instanceof Error &&
                        "code" in error &&
                        error.code === "MCP_UPSTREAM_TOOL_ERROR"
                      ) {
                        const missing = await missingInventoryFields(context, request.query).catch(
                          () => [],
                        );
                        exec.signal.throwIfAborted();
                        if (missing.length)
                          throw Error(
                            "GEA_AGED_FIELDS_MISSING: 当前 OpenBKN 库存记录未返回报告所需字段 " +
                              missing.join("、") +
                              "。请核对字段发布和读取权限。" +
                              error.message,
                            { cause: error },
                          );
                      }
                      throw error;
                    }
                    if (
                      /DENIED|FORBIDDEN|UNAUTHORIZED|NOT_ALLOWED|SESSION_CHANGED|UNAVAILABLE/i.test(
                        String(error),
                      )
                    ) {
                      child.kill();
                      throw error;
                    }
                    reply = {
                      error: String(error).includes("timeout") ? "BKN 查询超时" : "BKN 查询失败",
                    };
                  }
                  child.stdin.write(JSON.stringify(reply) + "\n");
                }
              } finally {
                lines.close();
                child.stdin.end();
                if (exec.signal.aborted) child.kill();
              }
              const code = await exited;
              exec.signal.throwIfAborted();
              if (code !== 0 && !(branch === "sales" && code === 1))
                throw Error("取证工作程序未完成：" + detail);
              const failures =
                branch !== "sales"
                  ? []
                  : (JSON.parse(await readFile(join(run, "failures.json"), "utf8")) as unknown[]);
              const target = join(destination, branch + ".json");
              const pending = join(destination, branch + "-" + randomUUID() + ".tmp");
              try {
                await copyFile(join(run, branch + ".json"), pending);
                exec.signal.throwIfAborted();
                await rename(pending, target);
              } finally {
                await rm(pending, { force: true });
              }
              completed = failures.length === 0;
              if (prepare) {
                const bytes = await readFile(target);
                const inputHash = createHash("sha256").update(bytes).digest("hex");
                const receiptDirectory = join(destination, "four-agent-v1", inputHash);
                await mkdir(receiptDirectory, { recursive: true });
                const data = JSON.parse(bytes.toString("utf8"));
                return JSON.stringify({
                  inventory: target,
                  inputHash,
                  receiptDirectory,
                  rows: data.expected_rows,
                  products: data.products,
                  quantity: data.total_qty,
                  calls,
                  queryMs,
                  elapsedMs: Date.now() - started,
                });
              }
              return JSON.stringify({
                receipt: target,
                evidenceDirectory: run,
                failedBatches: failures.length,
                calls,
                queryMs,
                elapsedMs: Date.now() - started,
              });
            } finally {
              active.delete(cacheKey);
              await finish(context.interaction_id, completed).catch(() => {});
            }
          },
        }),
      ),
    );
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: "gea_aged_finish_report",
        description: "校验本次四分支回执，合并并生成可打开的 HTML 报告。",
        parameters: {
          inventory: { type: "string", required: true, description: "prepare 返回的库存绝对路径" },
          inputHash: { type: "string", required: true, description: "prepare 返回的输入摘要" },
        },
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: value }],
        },
        async execute(args, exec) {
          const agent = exec.agent;
          if (
            !agent?.session.header.cwd ||
            ctx.sessionProjections.stateOf(agent.session, "agentPreset") !==
              AGED_INVENTORY_AGENT_CODE
          )
            throw Error("需要本轮授权会话");
          await reportGateway(ctx, business, exec.signal);
          const { r05, renderer } = reportFiles(business);
          const workspace = await realpath(agent.session.header.cwd);
          const inventory = await confined(workspace, args.inventory);
          const bytes = await readFile(inventory);
          const digest = createHash("sha256").update(bytes).digest("hex");
          if (digest !== args.inputHash) throw Error("输入摘要不匹配");
          const snapshot = JSON.parse(bytes.toString("utf8")).snapshot;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) throw Error("日期无效");
          const cwd = dirname(inventory);
          const receipts = await confined(workspace, join(cwd, "four-agent-v1", digest));
          for (const branch of ["sales", "base", "warehouse", "product"])
            await confined(workspace, join(receipts, branch + ".json"));
          const run = (file: string, argv: string[]) =>
            new Promise<void>((resolve, reject) =>
              execFile(
                file,
                argv,
                {
                  cwd,
                  windowsHide: true,
                  signal: exec.signal,
                  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PYTHONIOENCODING: "utf-8" },
                },
                (err, _, stderr) =>
                  err ? reject(Error(stderr.slice(-1400) || err.message)) : resolve(),
              ),
            );
          const started = Date.now();
          await run(python, [
            "-B",
            "-X",
            "utf8",
            join(dirname(r05), "coordinate.py"),
            "merge",
            inventory,
            cwd,
          ]);
          const analysis = await confined(workspace, join(receipts, "analysis.json"));
          const report = join(cwd, "大日期分析报告-" + snapshot + ".html");
          const tmp = join(cwd, randomUUID() + ".html");
          try {
            await run(process.execPath, [renderer, analysis, tmp]);
            await rename(tmp, report);
          } finally {
            await rm(tmp, { force: true });
          }
          return JSON.stringify({ report, analysis, elapsedMs: Date.now() - started });
        },
      }),
    ),
  );
}
