# 桌面安装包与在线更新交付

Mac 和 Windows 构建只生成文件，不发布 OSS。正式交付统一使用 `release:desktop`，一次处理固定安装包和客户端内置的在线更新源。不能只上传 DMG / EXE 后宣称客户端发版完成。

```sh
# 读取成功的构建 artifact，核对最终文件、版本、源码及更新清单
corepack pnpm release:desktop --artifacts /absolute/downloaded-artifact --source-sha FULL_GEA_SHA

# 双端验收和本次正式发行授权齐备后，交换两个 artifact 目录再串行执行另一端
corepack pnpm release:desktop --publish --source-sha FULL_GEA_SHA \
  --artifacts /absolute/mac-artifact --paired-artifacts /absolute/windows-artifact \
  --acceptance /absolute/full-ui-acceptance.json --output /absolute/new-mac-publication-receipt.json
```

输入目录必须包含原始成功 `result.json` 及同次构建的完整更新文件。Mac 需要已签名、公证的 DMG、ZIP、ZIP blockmap 和 `nightly-mac.yml`；Windows 需要签名 EXE、EXE blockmap 和对应频道的清单。允许 artifact 保留原目录结构。不重新打包或修改已经发布的同版本文件。

Windows 0.2 原频道沿用 `nightly.yml`。Windows 0.4 使用 Certum 同目录的 `stable.yml`。仅首次跨代的构建回执标明 `fromNightly: true`，附同字节的 `nightly.yml`。过渡版先更新并读回 stable，再更新 nightly，原版经 nightly 进入 0.4 后继续从 stable 更新。验收第一跳用受控 nightly，第二跳用受控 stable。后续构建仅更新 stable。更高的验收版只用于受控环境。

Windows 未签名隔离候选可用 `release:desktop --local-candidate --artifacts <目录> --source-sha <提交>` 在本机复核构建回执和文件。结果为 `validated-unsigned-candidate`，不用于签名、实机验收或发布。

发布器先核原始构建产物和已经通过的实机回执，才读取 OSS 凭据。双端发行的每次调用都核两端，即使本次只写一个平台的清单。一端缺回执、验收失败或产物摘要不符时，安装包和更新文件均不得写入公网。获明确单平台发行授权时，用 `--single-platform` 代替 `--paired-artifacts`，并提供该平台的完整回执；发布结果记录单平台范围。

验收通过后才上传固定安装包和在线更新载荷。每个对象均须匿名完整读回并核对摘要，最后才更新清单并匿名回读。上传或下载校验失败时，旧清单保留。同名不同字节、清单降级和同版本变更均拒绝。发布前再次核对旧清单，发现其他发行者更新则停止。所有发行者须串行使用本入口。若一个平台分发成功而另一端上传失败，记录已分发平台，修复后用同一份产物和回执继续。两个平台的 PUT 无法原子提交。

`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET` 沿用本次获授权发行环境，不写入仓库或自动增加 GitHub secrets。写入仅限 `client-release/raw/<source>/desktop/` 及对应平台的 `client-release/electron/`。公开读取权限只设置在所发对象上，不改桶策略。旧载荷保留供差分更新使用。

## Windows 安装方式与专项验收

[Windows 构建](windows-complete-local/build.mjs)默认沿用 electron-builder 的 NSIS 完整安装器，Certum 与旧 PFX 都核对外层 EXE 和主程序签名、时间戳及发布者。更新清单必须唯一指向同一 EXE，核对文件名、版本、长度和 SHA-512。仅显式设置 GEA_MSI_UPDATE=true 的 MSI 专项重组外壳并额外校验 MSI 与恢复程序，仍沿用[版本清单](windows-complete-local/windows-predecessors.json)和[迁移清单](windows-complete-local/360-layout-changes.json)。MSI 专项回执不能作为 NSIS 安装或更新验收。

普通 PR 在 [Company update](../.github/workflows/company-update.yml) 的 Windows startup 作业逐个运行离线 PowerShell 用例。候选源码检查覆盖迁移、恢复、签名输入传输和工作流分派。两者都不会触发 360 签名专项。普通签名机只构建单版，不运行 360。正式发布前须在隔离环境复验本次实际交付原件，核对摘要和连续两跳更新。候选专项回执仅对该次签名原件有效。

签名前在 [Delivery fixtures](../.github/workflows/delivery-fixtures.yml) 手动选择 `codex/gea-360-signed-1215`，仅开启 `windows_recovery_only`。保留 windows_recovery_case=all 时，Windows 预检成功后运行四个未签名 MSI 恢复小样。排查单项失败时可选 small、committed、rollback 或 logon，仅生成该项 msi-diagnostic 回执，不能替代完整四项 msi-evidence 或用于签名放行。两种模式均不申请签名环境或密钥。与签名专项同时开启时，两项均不执行。

环境对照在同一分支仅开启 `windows_guard_only`。三个专项开关互斥。两台托管机串行下载并验签同一份 360 安装器。A 只观察，B 默认安装，两台各观察五分钟，再用预装 WiX 从同一份定义和固定文本各自在本地生成一个用户级 MSI，核对安装、文本、用户登记和卸载。两台分别记录定义、文本和包摘要，均不接触 GEA 安装包或签名环境。各阶段只上传脱敏摘要。缺少后续记录时，结论止于最后一次已上传的观察，不能将失联直接归因于 360。签名分机也会在安装前、防护就绪、安装和重开时保留阶段摘要，最终结果仍看完整验收回执。

本次 360 签名专项在同一分支仅开启 `windows_candidate_acceptance`。仅限登记仓库及授权发起人，重新运行也核对操作者。交付入口的 `windows-candidate` 作业直接绑定 `windows-certum` 环境，仅认证步骤读取签名凭据。签名安装包以与提交和运行编号绑定的密文传给隔离验收机器。`signed-acceptance` 只接收场景清单和本次提交的传输密钥，恢复小样不接收密钥。按提交使用独立的 `GEA_QA_TRANSFER_<完整提交>` 密钥，勿在日志、回执或文档记录密钥值。专项读取已发布基线，在受控源验证两次更新，保持正式更新源、发布权限和客户端防护设置不变。

- [签名场景](windows-complete-local/360-matrix.ps1)覆盖无防护对照、先装 360 或先装客户端、逐个历史版本覆盖、从 20261214.1 原生连续更新与数据核验、同版修复、安装中断及路径边界。
- [恢复验收](../.github/workflows/verify-msi-recovery.yml)单独执行安装路径预检和中断、已提交免重装、回退、登录恢复四组小包验证。
- 分机最多同时运行四台。安装前的 `gea-input-*` 回执只证明输入和环境核对，实际执行看 `gea-360-*` 回执。缺最终回执时按执行未完成记录。目录联接拒绝在独立路径预检验证，防护组验证非空目录拒绝和安装树无联接。
- 逐项核对签名包摘要、系统镜像、时间、原快捷方式的首开与重开、窗口、Host、功能、配置、草稿和会话历史。部分完成、阻断及未核实的防护策略和例外单独记录。Windows Server 隔离结果、Windows 10、真实账号与发布验收分别留证。安装成功或脚本通过都不能证明员工电脑稳定启动。

## Hindsight 安装输入

公司三包仍是独立的更新组合；完整桌面另外必须携带 `@cleverc2200/dsh-personal-memory`。将该插件已发布的不可变归档加入 `input.seed.packages`，使用自己的 `name`、`version`、`url`、`sha256`，并以 `sourceSha` 固定其已合入源码。URL 与其他包一样使用 `plugin-release/packages/<sha256>/<name-version>.tgz`，不接受分支、可变链接或查询参数。

构建前缺少个人记忆归档或来源提交时立即失败。归档必须包含实际编译的 `lib/client.js`、设置入口和 Host / bundle 入口，并与本次 GEA peer 兼容。双端沿现有 company seed 安装和离线首装验证全部包；旧三包 seed 保持可读，已安装用户的设置、历史、禁用及卸载选择保留。个人记忆自动生成开关由现有插件与服务端管理，打包过程不启用它。

## 验收边界

`release-plan.json` 表示完整更新文件通过构建校验。`published-and-anonymously-verified` 表示该平台完成公网读回，`updateAcceptance` 记录发布前的实机回执核验结果，`acceptanceScope` 记录双端或单端验收范围。正式 Release 和下载入口在获授权且对应平台发布、读回通过后更新。源码 CI、下载校验及脚本重开客户端均不代替真实界面自动重启。

### 每版双端完整更新回归

1. 固定本版完整签名产物和来源提交，分别记录 Mac、Windows 上一版实际分发版本。用它们的已安装客户端及已有配置、非空历史会话作为基线，保全原资料。个人正式资料须在当前授权内操作；没有可用设备或权限时保留未完成状态，继续完成不依赖它的工作。
2. 在旧版内置 Node 中运行 `desktop-update-data.mjs --home DSH_HOME --capture PRIVATE_SNAPSHOT`。Mac 使用 `ELECTRON_RUN_AS_NODE=1 APP_EXECUTABLE --expose-internals SCRIPT ...`；Windows 用 `ProcessStartInfo` 设置同一环境变量并等待进程退出、捕获退出码。快照含原配置和完整会话，只保存在私有目录，不能上传或提交。
3. 只让验收设备使用受控候选源，保持正式更新源和正式下载入口继续提供原版。候选源中的清单、安装包、更新载荷和 blockmap 均使用待发布的原始字节。正常打开旧版，通过真实产品入口检查、下载并点击安装重启。已自动下载就绪时从真实待重启入口开始。记录实际下载来源、文件摘要和签名验证，保留私有界面及进程观察证据。受控源的配置不能替换更新器、修改重启参数或重签产物。
4. 由原生更新流程自动拉起新版。观察旧进程退出及新版正常窗口，保持默认重启参数和原更新器；升级后由测试脚本、快捷方式或终端启动新版的结果不计入本项。Windows 记录自动新进程的 `--updated`，Mac 观察原生替换后的新窗口。随后确认版本及“已是最新版”、原账号恢复和工作台正常打开，核平台签名及安装位置。
5. 用新版内置 Node 运行同一工具 `--home DSH_HOME --before PRIVATE_SNAPSHOT --output NEW_DATA_RECEIPT`。它核已安装 seed 的实际 Core 文件，逐项比较用户配置、每个原会话头及原事件，允许追加事件。首次从 `.dsh` 迁移时，在新版正式目录执行，并额外核对从安装包推导的业务环境、数据路径和插件频道。空资料不能替代保留回归。原始失败保持私有，成功回执只含版本、数量与核对结果。清理本轮临时任务及调试端口，保留必要恢复材料并让新版正常打开。
6. 涉及更新器、启动器、签名或更新源协议时，从已经装上的待发版继续升级到一个更高的签名验收版，并在受控源重做原生重启与数据核验。用待发版签名安装包演练独立下载安装和同版本覆盖修复，核配置和历史。按下面的合同汇总回执。核验通过后才正式分发，并核真实来源、版本和文件摘要。[双端实际结果](../docs/collaboration/changes/2026/11/12/desktop-upgrade-recovery.md)是历史案例，下次以新回执为准。

```sh
corepack pnpm release:desktop --verify-update --source-sha FULL_GEA_SHA \
  --mac-artifacts /absolute/mac-artifact --windows-artifacts /absolute/windows-artifact \
  --acceptance /absolute/full-ui-acceptance.json --output /absolute/new-acceptance-result.json
```

发布前可单独使用 `--verify-update` 只读核验，不安装、不启动客户端。单平台验证使用 `--single-platform --artifacts /absolute/artifact`。历史 `schema: 1` 双端回执仍可只读核验。正式发布统一要求 `schema: 2`，每次发布直接重验原始产物和回执。回执由实际验收者填写，机器核验覆盖完整性和产物匹配，观察结果和候选源隔离由验收者确认。

### 完整界面回执合同

顶层为 `schema: 2`、`status: "passed"`、本次 `version`、`sourceSha`、布尔值 `updateChainChanged` 和 `platforms`。发行负责人按本轮改动填写 `updateChainChanged`。Windows 换证过渡版始终要求继续更新证据。`platforms` 在双端发行时包含 `mac-arm64` 和 `win-x64`，单端授权时仅包含目标平台。

| 字段                                                                                                                    | 来源与通过条件                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fromVersion`、`toVersion`                                                                                              | 实际旧版和新版，前者须早于本次版本                                                                                                                                                    |
| `controlledSource`、`candidateFeedUrl`                                                                                  | `true` 和本次实际使用的受控清单地址，禁止使用正式 OSS 主机                                                                                                                            |
| `fileSha256`                                                                                                            | 受控源实际使用的完整文件名到 SHA-256 的映射。包含 DMG / EXE、Mac ZIP、blockmap 和更新清单，逐项比对待发布原件                                                                         |
| `signatureVerified`                                                                                                     | 已安装正式应用验签通过，值为 `true`                                                                                                                                                   |
| `ui.entry`                                                                                                              | 实际入口为 `check-download` 或 `restart-ready`                                                                                                                                        |
| `ui.downloadVerified`、`installAndRestartInvoked`、`normalSuccessorWindow`、`accountResumed`、`currentVersionAndLatest` | 均为 `ui` 内字段，由实际观察逐项确认 `true`                                                                                                                                           |
| `relaunch`                                                                                                              | `method: "native-updater"`、`manualSuccessorLaunch: false`、`flagsUnmodified: true`、`updaterOrCoordinatorIntercepted: false`                                                         |
| `data`                                                                                                                  | 原样嵌入新版 `desktop-update-data.mjs` 成功回执，旧版、新版须匹配本项                                                                                                                 |
| `nextUpdate`                                                                                                            | 更新链变化时填写。`fromVersion` 为本次版本，`toVersion` 是更高签名验收版，记录该验收版 `installerSha256`、`feedSha256`，以及与第一段相同的受控源、签名、`ui`、`relaunch`、`data` 证据 |
| `recovery`                                                                                                              | 更新链变化时填写。记录本次签名安装包的 `installerSha256`，以及通过的 `signatureVerified`、`independentDownloadVerified`、`coverInstallVerified` 和同版覆盖前后的 `data`               |

如果正式分发后发现更新故障，停止继续分发。已更新用户从独立入口取得经签名、且通过覆盖和数据保留验证的修复包，避免依赖出故障的更新器。`nextUpdate` 的验收版只用于受控环境。

快照、用户配置值、会话内容、身份标识、受控源地址和原始截图保持私有。公开发布结果只含核验状态、范围及正式产物身份。CI 使用合成夹具检查发布门槛与数据核验。
