# 库存页面本地开发指南

谭畅，先在 Workbench 跑通四个页面，再根据需要接入 GEA。只改展示、筛选或加载状态时，完成第 1～4 节即可。此时用的是模拟数据，不需要登录、部署配置、GenUI 或第三方侧栏仓库。需要查看实际库存时，再完成第 5～6 节。

| 页面     | Workbench 源码目录              | 浏览器用例（在 `tests/` 下）             |
| -------- | ------------------------------- | ---------------------------------------- |
| 全链库存 | `business/inventory-qll`        | `qll-category-tree.browser.mjs`          |
| 基地库存 | `business/inventory-aqkc`       | `base-stock-batch-selection.browser.mjs` |
| 分仓库存 | `business/inventory-fc`         | `fc-data-day.browser.mjs`                |
| 客户库存 | `prototypes/inventory-customer` | `customer-inventory-loading.browser.mjs` |

客户库存从 `entry.js` 进入，构建脚本是 `scripts/build-customer-prototype.mjs`。`inventory-dealer` 是另一个入口。四个页面的菜单映射在 `src/company/navigation.ts`。页面动作归 Workbench，业务资源与计算归 Manage，身份、授权和业务请求归 GEA Host。

## 1. 准备机器

以下命令在同一个 Bash 终端中依次运行。任一步报错时先停下排查。推荐 macOS 或 Linux。Windows 请在 WSL2 的 Linux 用户目录内运行整套命令。完整启动用到了 `/usr/bin/git`，原生模块准备脚本只支持 macOS 和 Linux。Windows 原生终端不适用这套启动流程。

- 准备 Git、Node.js 24、npm 11.11.0、Corepack、tar 和 C 编译器。macOS 可用 Xcode Command Line Tools，Linux 安装编译工具链。Node 安装目录需有 `include/node/node_api.h`。
- 需要 GitHub 上 CleverC2200 的三个插件仓和公司版 deepseek-harness 的读取权限。完整联调另需 dsh-genui 源码和 Release 下载权限。首次安装需能访问 npm 和 Playwright 下载源。
- 每人用自己的空目录。SDK 构建至少预留 10 GiB 可用空间，另留源码、依赖和浏览器下载空间。不要复制他人的 node_modules、登录态或正式客户端目录。

```bash
node -v
npm -v
corepack --version
git --version
cc --version
node -e 'require("node:fs").accessSync(require("node:path").resolve(process.execPath,"../../include/node/node_api.h"))'
```

## 2. 获取源码并确定路径

首次搭建使用空目录。已有同名目录请换一个新名称，并同步修改后面的 DEV 路径。每一步成功后再继续。`source` 是源码装配要核对的 Git 远端名。用凭据管理器登录，勿把令牌写入 URL。

```bash
mkdir "$HOME/gea-inventory"
cd "$HOME/gea-inventory"
mkdir integration
for repo in dsh-agent-workbench dsh-agent-manage dsh-gea-plugin; do
  git clone --origin source --branch main "https://github.com/CleverC2200/$repo.git" "integration/$repo" || break
done
git clone --origin source --no-checkout https://github.com/CleverC2200/deepseek-harness.git core-source
```

以下变量在每次新开终端时设置。更换根目录时改第一行。

```bash
export DEV="$(cd "$HOME/gea-inventory" && pwd -P)"
export W="$DEV/integration/dsh-agent-workbench"
export M="$DEV/integration/dsh-agent-manage"
export G="$DEV/integration/dsh-gea-plugin"
export CORE="$DEV/official-latest-standard"
```

**确认拿到四源版本。** 如果收到随文档提供的本地交付包，先按包内说明将两个仓切到配套提交，再继续。下列检查应输出 Workbench、Manage、GEA 和 GenUI 四项。看到其他上游时，先核对分支及提交。不要手改锁文件、建空目录或链接任意版本来跳过检查。

```bash
cd "$G"
node --input-type=module -e 'import {sourcePlugins} from "./scripts/source-composition.mjs"; console.log(sourcePlugins.map(x=>x.repo)); if (sourcePlugins.length!==4) process.exitCode=1'
for dir in "$W" "$M" "$G"; do git -C "$dir" log -1 --format="%h %s"; done
```

## 3. 生成公司 Core 和 SDK

`official-latest-standard` 是公司 Core 的独立构建目录，由脚本创建。不要预先把 core-source 改名或链接过去。脚本读取三仓相对路径，所以必须保留 `integration` 这一级。版本取自 GEA 的 `scripts/ci-core-policy.json` 中的 required，本次为 `17746ac3`。省略 `--core-head` 会选到另一个历史适配版本。

```bash
cd "$M"
export CORE_HEAD="$(node -p 'require(process.env.G+"/scripts/ci-core-policy.json").required[0].head')"
git -C "$DEV/core-source" cat-file -e "$CORE_HEAD^{commit}"
node "$M/scripts/prepare-official-sdk.mjs" --prepare --reuse-prepared \
  --source "$DEV/core-source" --core "$CORE" --core-head "$CORE_HEAD" \
  --with-web --with-flock
git -C "$CORE" rev-parse HEAD
```

最后一行应与 `echo "$CORE_HEAD"` 一致，准备脚本应返回 `prepared`。如果只跑页面用例，可省去 `--with-web --with-flock`，需要完整联调时再带上两项重跑。首次构建会下载依赖、编译类型和客户端，等待上一条成功再继续。

## 4. 构建页面并本地调试

```bash
cd "$M"
corepack pnpm install --frozen-lockfile --prefer-offline --ignore-scripts
cd "$W"
npm ci --ignore-scripts --prefer-offline --no-audit
(cd business/inventory-apsplan/source && npm ci --ignore-scripts --prefer-offline --no-audit)
npm run build:plugin
npx --no-install playwright install chromium
```

Workbench 会打包 Manage 中的 MPS 计算模块。先装 Manage 依赖，再装 Workbench 和 APS 子目录各自的依赖。遇到 `Could not resolve "javascript-lp-solver"`，先检查 Manage 是否完成安装。Linux 如缺少浏览器系统库，可由具备系统安装权限的人运行 `npx --no-install playwright install-deps chromium`。确认四个 HTML 都已生成，再运行四组用例。

```bash
cd "$W"
for id in qll aqkc fc customer; do
  test -s "lib/business/inventory-$id/index.html" && echo "$id OK"
done
node --test --test-concurrency=1 \
  tests/qll-category-tree.browser.mjs \
  tests/base-stock-batch-selection.browser.mjs \
  tests/fc-data-day.browser.mjs \
  tests/customer-inventory-loading.browser.mjs
```

本次四组共 28 个用例。以当前提交的结果为准，确认 `fail 0`、`skipped 0`。覆盖全链品类树、基地批次选择、分仓日期和客户库存的加载与异常状态。默认无头运行，不会弹出完整客户端。

**改完页面后**，在 `$W` 重新执行 `npm run build:plugin`，只跑相关文件即可。例子如下。

```bash
cd "$W"
npm run build:plugin
node --test tests/customer-inventory-loading.browser.mjs
```

想看点击过程，可在本地将对应测试的 `chromium.launch` 选项改为 `headless: false, slowMo: 300`，在要停住的位置加 `await page.pause()`，重跑单文件后从 Playwright Inspector 查看 DOM 和网络请求。调试结束只撤销自己加的临时改动。直接双击 HTML 缺少宿主通信和权限上下文，不能据此判断真实库存是否能读取。

## 5. 准备完整 GEA 环境

在第 3 节已启用 Web 和 flock 的前提下继续。项目使用 Corepack 分别读取各仓版本。当前 Manage 为 pnpm 11.17.0，GEA 为 pnpm 11.27.0。GenUI 必须使用固定源码和校验过的发布产物。已有其他版本的源码仓可以保留，无需挪动。

```bash
cd "$G"
node --input-type=module <<'JS'
import {prepareQualityUpstreams,bindQualityUpstreamInputs} from './scripts/quality-upstreams.mjs'
const {root} = await prepareQualityUpstreams('../../quality-upstreams')
const result = await bindQualityUpstreamInputs(root,'../../upstream-inputs',{prepare:true})
console.log(result.status,result.genui.head)
JS
cd "$M"
corepack pnpm run build
cd "$G"
corepack pnpm install --frozen-lockfile --prefer-offline
corepack pnpm run build:plugin
node scripts/runtime-environment.mjs --core "$CORE" --purpose source
```

若直接下载 Release 因权限失败，可登录获授权的 GitHub 账号后下载 [固定发布包](https://github.com/CleverC2200/dsh-genui/releases/tag/v0.16.0-company.1)。按 `scripts/quality-upstreams.json` 的 `genui.sha256` 核对原始 tgz，在空的 `$DEV/quality-upstreams/upstream-assets/genui-0.16.0-company.1` 下解开包内 `package/` 这一层，使 `package.json` 就在该目录。重跑本节会再次校验每个文件。

预期 GenUI 返回 `prepared` 和本次的 `d321a1cb…`，最后一条返回 `ready` 且 `companions` 为 true。`upstream-inputs/genui` 指向 `quality-upstreams/upstream-assets/genui-0.16.0-company.1`。GEA 的 `corepack pnpm dev` 只持续编译 Host 和 client，不启动服务，也不会重编 Workbench。不要让 watch 和单次构建同时写入同一目录。

## 6. 源码联调与启动

**先做离线检查。** 保存并在自己的开发分支提交本次变更，确保三仓 `git status --short` 均为空，构建产物与提交一致。以下命令生成独立的 Workbench 源码副本，校验页面和业务资源，写出本机的四源记录与三仓候选清单。它不访问库存服务。每次换提交或重建后，重新执行本节并使用新目录。

```bash
cd "$G"
export RUN="$(mktemp -d "$DEV/run-XXXXXXXX")"
git clone --no-local --no-checkout "$W" "$RUN/workbench-source"
git -C "$RUN/workbench-source" remote add source "$(git -C "$W" remote get-url source)"
git -C "$RUN/workbench-source" checkout --detach "$(git -C "$W" rev-parse HEAD)"
node --input-type=module <<'JS'
import {execFileSync} from 'node:child_process'
import {writeFile} from 'node:fs/promises'
import {readPreparedWorkbench, prepareWorkbenchAssets} from './scripts/quality-workbench.mjs'
import {verifyQualityUpstreams} from './scripts/quality-upstreams.mjs'
import {resolveSourceInputs} from './scripts/source-profile.mjs'
const {DEV, RUN, G, W, M} = process.env
const head = dir => execFileSync('git',['-C',dir,'rev-parse','HEAD'],{encoding:'utf8'}).trim()
const manage = {path:M, head:head(M)}
const args = {source:RUN+'/workbench-source', prepared:W, head:head(W), manage}
const receipt = RUN+'/workbench.json'
await writeFile(receipt,JSON.stringify(await readPreparedWorkbench(args)))
const page = await prepareWorkbenchAssets({...args, receipt, assets:RUN+'/pages'})
const gen = await verifyQualityUpstreams(DEV+'/quality-upstreams')
const repo = (name, dir) => ({repo:name,source:dir,commit:head(dir),dependencies:dir+'/node_modules'})
const owners = [repo('dsh-agent-workbench',W),repo('dsh-agent-manage',M),repo('dsh-gea-plugin',G)]
const records = [{...owners[0],...page}, ...owners.slice(1), {
  repo:'dsh-genui', source:gen.root+'/upstream-reference/dsh-genui', commit:gen.genui.head,
  assets:gen.root+'/upstream-assets/genui-0.16.0-company.1',files:gen.genui.files,dependencies:G+'/node_modules'
}]
await resolveSourceInputs(records,{requireEntries:true})
await writeFile(RUN+'/sources.json',JSON.stringify(records,null,2))
await writeFile(RUN+'/candidate.json',JSON.stringify({
  core:head(DEV+'/official-latest-standard'),
  repositories:owners.map(x=>({repo:x.repo,path:x.source,head:x.commit}))
},null,2))
console.log(RUN)
JS
node "$W/scripts/verify-candidate-input.mjs" --input "$RUN/candidate.json" --checkout "$G"
corepack pnpm run source:check --sources "$RUN/sources.json"
```

若只做本地调试，可到这里结束。成功时，`$RUN/candidate.json`、`$RUN/sources.json` 和页面目录都属于本次提交。`source:check` 做类型和输入检查，未启动业务服务。

**接入真实环境还需要三项材料。**

1. 由项目负责人提供获准的测试环境配置 `deployment.json`。`gea.config.example.json` 仅供对照结构。显式传 `--config`，避免误用默认的 `gea.config.json`。部署配置单独保管，不放到 Git 目录。
2. 由负责人确认这次允许启动的范围、本人账号和库存读取权限。只调库存时勿使用正式客户端的凭据或复制别人的用户目录。
3. 准备本次独立的运行目录和组合。下面选择新组合，要求该目录没有运行中的 Host。先将 `CONFIG` 设为测试配置文件的真实绝对路径。

```bash
cd "$G"
export CONFIG="${CONFIG:?请先设置测试配置文件的绝对路径}"
export RUNTIME="$RUN/runtime"
umask 077
node --input-type=module <<'JS'
import {readFile} from 'node:fs/promises'
import {readDeployment} from './scripts/deployment.mjs'
import {prepareSourcePlugins,selectSourceCombination,readSourceSelection} from './scripts/source-profile.mjs'
const {CORE,RUN,RUNTIME,CONFIG} = process.env
const sources=JSON.parse(await readFile(RUN+'/sources.json','utf8'))
const config=await readDeployment(CONFIG,{credentialEnv:{}})
const snapshot=await prepareSourcePlugins(CORE,RUNTIME,config,{sources})
await selectSourceCombination(RUNTIME,snapshot.id,CORE)
const {id,manifestSha256}=await readSourceSelection(RUNTIME)
console.log({id,manifestSha256})
JS
```

把本地生成的候选路径、Core 和运行目录、配置文件路径及上一步的组合 ID 和摘要交给本次联调负责人核对。按 [窗口准入](window-launch-admission.md) 采用 `source-host` 和 `selection`，绑定本机产物、配置摘要和实际额度。取得配套的窗口文件绝对路径 `WINDOW`、任务标识 `CASE_ID`、负责人标识 `OWNER` 和冻结文件摘要 `FREEZE_SHA256` 后，在同一个终端执行。不要复用他人的授权文件或把示例额度当成授权。

```bash
cd "$G"
corepack pnpm start --window "${WINDOW:?缺少窗口文件}" \
  --case "${CASE_ID:?缺少任务标识}" --owner "${OWNER:?缺少负责人标识}" \
  --freeze-sha256 "${FREEZE_SHA256:?缺少冻结摘要}" \
  --config "$CONFIG" --runtime "$RUNTIME" --port 0
```

启动的是本机 Web Host。用浏览器打开终端打印的本地地址，端口由系统分配。不要转发含令牌的完整链接。用本人的测试账号登录，在库存菜单逐页核对日期、组织和数据范围。看不到菜单先核对账号权限。结束时在本终端按 Ctrl+C。不要操作其他客户端进程。源码组合是构建时的快照，改代码后仅刷新页面不会装载新产物。

## 常见问题

| 现象                                                       | 处理                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 找不到 `../../official-latest-standard` 或 Cordis 类型     | 在三个插件仓各自的上两级检查 Core 目录，确认第 3 节构建结束，目录里已有 `vendor/cordis/lib`。                            |
| `SDK_PRIVATE_CHECKOUT_REQUIRED`、`SDK_CORE_MISMATCH`       | 核对 `CORE_HEAD`。用空目录重做独立 SDK，保留已有目录，不手改标记。                                                       |
| `SessionFeedbackSubmitRequest`、`settings.update` 类型缺失 | 先比对 `git -C "$CORE" rev-parse HEAD` 和 GEA 当前 required。能编译单一页面不代表 SDK 匹配。                             |
| GenUI 路径缺失、下载被拒或 `QUALITY_UPSTREAM_HASH`         | 检查 GitHub 仓库及 Release 访问权限。按 `scripts/quality-upstreams.json` 核版本和摘要，使用新目录重做第 5 节的准备步骤。 |
| `SOURCE_PLUGIN_DIRTY` 或 `CANDIDATE_DIRTY`                 | 查看三仓状态，保存自己的工作。只在干净、已提交的工作树做第 6 节。                                                        |
| `SOURCE_ASSET_PROVENANCE_REQUIRED` 或页面没变化            | 重新构建 Workbench 并生成新的页面目录及四源记录，核对当前运行目录。                                                      |
| `WINDOW_*`、`GEA_CONFIG_FILE`                              | 检查当前窗口状态、配置路径、组合 ID 和摘要。配置、路径或构建有变化时重新核对授权材料。                                   |
| 只看到空白或无法读取数据                                   | 区分浏览器测试、静态 HTML、已登录的 Host。只有最后一种能证明实际业务读取。                                               |

排查时附上系统、Node 版本、三个仓和 Core 的提交号、失败的命令及第一条报错。隐去账号、密钥、令牌和业务数据。
