# 插件来源与整组更新

客户端启动后，GEA Host 检查一次插件频道；之后每两小时检查一次，计时从本次 Host 启动开始。后台检查不安装插件，检查重叠时复用进行中的检查，退出时取消计时。账户右侧的更新提示调用既有整组更新入口；安装后的重启和失败详情沿用插件管理流程。

Host 使用 [createPluginReleaseSource](../src/host/plugin-release-source.ts) 检查频道并下载已验证归档。配置必须显式声明 `channel`、`channelUrl`、`allowed` 的 HTTPS origin/pathPrefix和 `authenticationRef`。pathPrefix 以 `/` 起止；URL 不含凭据、查询、fragment、编码路径或反斜杠。没有默认 OSS 地址或认证引用。

调用者提供 `resolveAuthentication(reference, url, signal)` 与绝对 `trustDirectory`。认证引用由 Host 按已批准读取凭据解析，返回本次请求 headers；业务 token 与 client 登录投影不参与。所有请求拒绝重定向。`check(signal)` 返回频道当前发布的已验证 PluginRelease，`download(release, absoluteCacheDirectory, signal)` 返回持久 tgz 路径。来源失败清除下载资格，原 inventory 由调用者保留。检查串行，迟到检查不能覆盖新检查；没有当前成功检查时不能下载。

频道 envelope 为 `{payloadBase64}`，其中保存 JSON 清单的 Base64 字节。发布无需 keyId、公钥或签名私钥。新版 reader 忽略已有配置及 envelope 中多余的旧签名字段，可继续读取线上原频道；它不再验证这些字段。payload 使用 [PluginChannel](../src/shared/plugin-release.d.mts)，包含 schema 1、channel、正整数 revision、ISO issuedAt/expiresAt 和一至三个唯一公司包的 release 引用。未来时间容差五分钟，过期频道拒绝。release URL 的路径必须包含 release JSON 的 sha256 独立段，tgz URL 同样包含 tgz sha256。来源依次验证 HTTPS 来源、release hash、tgz size/hash、tar 路径及链接、最终 manifest 与 release 安装图。项目内的 `tar` 库流式遍历归档并读取 manifest。检查可取消，整次限时 30 秒。归档不得含 node_modules、链接或越界路径。

schema 1 可附带 `companionReleases`，此时 `releases` 只包含 GEA，companions 包含 Workbench/Manage 引用，两数组合计仍不超过三个包且不得重复。旧 GEA 忽略此字段，仅获得可独立安装的 GEA 更新；支持此字段的 GEA 解析后合并检查同一 payload 的全部引用，保持完整图与各包的来源、摘要和版本高水位保护。频道无需临时切换或修改客户端 URL。原 GEA 引用和 companion 引用保留分区，不能把 companions 平铺回旧 reader 的 `releases`。

个人记忆使用独立的可选 `optionalReleases` 引用，只允许 `@cleverc2200/dsh-personal-memory`，不改变原三包组合。旧 reader 忽略该字段，先沿原通道升级 GEA 并重启；新版 GEA 才会检查已安装且启用的个人记忆。未安装或停用时不阻断三包升级。完整客户端与三包联动的回执保持原合同，记忆插件走同一个插件下载、安装和重启确认流程，无需更换桌面安装器。

`mergePluginChannelRelease` 可更新个人记忆的可选引用；后续 `createPluginSuiteChannel` 保留它，防止三包发版将其丢弃。个人记忆的 release JSON 仍由最终生产归档投影，并沿用摘要、Core、安装图、版本高水位及保留数据的校验。0.1.0/0.1.1 没有运行版本标识，只允许真实 Loader 中已激活的旧模块进入首次升级；运行版本仍显示未知，直到新进程与新页面均确认目标包的编译版本。新包需提供 Host/client 的 `pluginPackageVersion`，并从生产归档排除开发依赖和脚本。

trustDirectory 内 approved-channel.json 以 0600 写入并 fsync 后原子替换。它保存频道 revision/payload 摘要和各包已批准版本/摘要，暂时从频道省略的包仍保留历史准入，不能借此重置回退或同版换内容保护，不含凭据。重建 source 后继续拒绝旧 revision、相同 revision 的不同 payload、包版本回退与同版换内容。损坏回执报错，不重置为首次检查。单 Host 持有该目录，调用者应保持这个归属。缓存目录为 0700，tgz 为 0600；下载失败移除本次 partial，已验证 tgz 保留供官方安装器的 file 引用和恢复使用。

[planPluginSuiteUpdate](../src/shared/plugin-release.mjs) 将同一频道修订中的三包视为一个更新目标。三个引用必须齐全且唯一；已经匹配的包保留。规划器检查实际 Core、禁止降级、同版内容冲突及数据迁移边界，再检查替换后的完整图，包括未更新的消费者与可选 peer。当前版本不能逐个替换，不代表最终组合不能整组升级。`planPluginUpdate` 保留给旧更新器升级路径验证。

不兼容诊断保留实际 semver 范围、当前依赖和整组候选依赖版本。旧诊断的 nextStep 仍能读取，新版统一操作不要求用户挑选更新顺序。

## 可选插件分发

已配置公司更新源的客户端沿用原入口更新 GEA。GEA 根据登录环境读取对应的可选插件清单。公司正式源和测试源可以互相定位，已有的 `testPluginDistribution` 仍可指定测试清单。两个环境分别记录已接受的清单和归档版本。新受管插件在 `stable` 或 `plugin-detail-test` 频道的 `managedReleases` 中登记作用域包名、不可变 release JSON 地址和摘要。使用 `mergePluginChannelRelease` 按包名新增或替换引用，保留其余条目。发布前照常校验归档、Core 支持、同版内容和数据兼容性。每个获准的条目自动参与[更新全部](plugin-update-controller.md#受管插件与更新全部)，无需追加包名分支。

Host 向当前登录环境核验用户和租户，随后读取对应清单和归档。受管桌面暂存安装结果，使用现有更新入口重启选中候选安装图。常规更新与可选插件安装共用同一个待重启名额。Host 为当前会话临时装载清单批准的版本。同一会话准备替换版本时，可以继续使用已核验并装载的版本。两个环境批准不同版本时，切换后按目标清单安装。切换身份、撤下包或停用插件时撤销对应入口。保留用户自行装入的同名插件。旧试点留下的持久启用项仅在旧管理记录与实际归档来源匹配时撤销。

## 列表与批量更新

公司 Core 保留官方插件页及顺序，只扩展已安装卡片。顶部刷新通过 `plugins.list.tools` 提供的 `registerRefresh` 同时检查公司插件。列表与详情共用同一个更新客户端和 Host 状态；关闭页面取消页面检查，已经受理的安装仍由 Host 持有。中文说明与无个人账号前缀的展示名使用官方 `locale/*.json` 元信息协议，安装标识保持原值。

手动检查从账户菜单进入，确认后分别检查桌面客户端和插件频道。左下角卡片显示可用更新与重启入口，插件列表和详情保留版本、状态及诊断。插件安装仍以已验证的整组计划提交，来源检查失败时不使用缓存计划安装。

`update-all` 校验传入的计划编号。仅有受管插件、仅有客户端或已有待重启任务时，客户端可以请求 Host 直接规划最新组合。Host 决定实际安装集合，客户端不能指定新包来源。三包缺失、来源失效、身份在准备期间变化或目标依赖冲突时，不提交部分安装。

业务插件回执用 `targets` 记录多个业务包的目标。合并安装的受管插件另记 `managedTargets`，按包名、版本和归档摘要核对。新进程核验业务插件 Host/client 及模块来源，受管插件按当前身份和清单核对动态装载。安装归档不授予业务权限。

桌面更新卡片通过公司 Core 的更新协调入口发起安装和重启，沿用任务确认与 Host 收尾。存在进行中或未知操作时，卡片保留当前状态。设置中的 GEA 接口日志复用 Workbench 原日志页面及身份投影。

有成员未装载时整组不生成更新计划，列表显示启用并重启的原因；受理前再次核全部成员装载状态。更新流程不自动启用插件。

## 生成独立发布输入

[source publication formatter](../scripts/production-manifest.mjs) 保留源码已有 peer 约束，包括经 GEA 实际消费接口验证的 Manage `.12 || .14 || .15` exact OR。验证覆盖 business-resources、user-agent-cube 与 forecast-source，不声明其它 Manage 版本或全部功能兼容。只有源码没有 companion peer 时才按明确版本输入生成 exact peer；辅助能力仍是 optional。普通三包交付按最终 manifest 完整图验证，不以三个版本相等或 GEA peer 字符串相等代替兼容性。semver 是明确的运行依赖，生产 stage 正常生成的 shrinkwrap 包含它。

`pnpm release:preflight --input /absolute/preflight.json` 检查本次发行候选。`create-plugin-release.mjs --archive /absolute/final.tgz --metadata /absolute/metadata.json --preflight /absolute/preflight.json --destination /absolute/new-output` 在写单包 release 前强制执行同一检查，archive 与 metadata 必须属于该输入。普通 `delivery:packages` 仍只负责三包打包，不要求正式发行的部署或升级起点。

preflight 使用以下文件合同，所有路径为绝对路径。sources、targets 与交付清单必须各含三个唯一公司包。`requiredCommits` 必须非空，记录本版必含的原提交或合并提交；每项必须是实际 source HEAD 的祖先。其它来源的明确排除仍由本票的来源清单说明，不能用排除记录代替必含提交。

未改变的 Workbench、Manage 已发布归档可在交付清单中使用 `source.kind: "immutable-published-archive"`。其 source.path/head 仍绑定干净源码，并必须等于本地已核实的 `v<version>` 标签提交；归档版本与摘要还必须匹配一个明确 deployed 输入。只有这些条件同时成立，才复用原归档而不要求再次构建。新 GEA 不接受此模式，继续核本次构建回执与输出字节。预检不认证 deployed 输入的取得过程，调用者须从实际受控发布来源读取并保留对应回执。

```json
{
  "schemaVersion": 1,
  "channel": "stable",
  "deliveryManifest": "/absolute/ordinary-delivery/manifest.json",
  "sources": [
    {
      "name": "COMPANY_PACKAGE",
      "path": "/absolute/source",
      "head": "FULL_SHA",
      "requiredCommits": ["REQUIRED_SOURCE_OR_MERGE_SHA"]
    }
  ],
  "targets": [
    {
      "archive": "/absolute/ordinary-delivery/packages/final.tgz",
      "metadata": "/absolute/metadata.json"
    }
  ],
  "deployed": [
    {
      "id": "stable-current",
      "channel": "stable",
      "installed": ["FULL_INSTALLED_MANIFESTS"]
    },
    {
      "id": "test-current",
      "channel": "plugin-detail-test",
      "installed": ["FULL_INSTALLED_MANIFESTS"]
    }
  ],
  "environment": {
    "core": {
      "head": "FULL_CORE_SHA",
      "version": "CORE_VERSION",
      "sdk": { "SDK_PACKAGE": "ACTUAL_VERSION" }
    },
    "installed": ["FULL_CURRENT_INSTALLED_MANIFESTS"]
  }
}
```

`channel` 指定目标频道。`deployed` 至少各提供一份标明频道的实际部署快照，并纳入候选包同版本已在任一频道或安装包分发的记录，即使频道已升级。已发布的安装包按其接收频道标记，两个频道共用的安装包可省略快照的 `channel`。`environment` 固定目标频道当前宿主的 head/version/sdk 与完整消费者 manifest，包括非公司包。三个公司 manifest 还须带实际部署归档的 `artifactSha256`。仅供预检和本地投影的旧输入可以同时省略目标和快照的 `channel`，所有快照仍参与版本下限校验。

门禁核实际 source HEAD 与源码修改范围，复用普通交付对 lib/client 生成输出的允许规则，生成输出仍须逐字节匹配构建回执与最终 TGZ。它读取 `deliveryManifest`，将每包的 archive 路径、sha256、name/version、source.head/path、锁和 buildReceipt 摘要绑定到实际文件。构建回执沿[普通交付合同](package-delivery.md)，每个输出同时核当前源码目录和 tar 内字节；相同版本的旧包不能借新 HEAD 的声明通过。

每个目标版本必须达到目标频道、共用部署快照和当前宿主的版本下限。同一包的同一版本必须在全部部署快照和当前宿主中使用相同归档字节。门禁用当前 `environment` 调用 `planPluginSuiteUpdate` 校验完整目标组合，保留非公司消费者与 Core SDK 约束。当前托管发行使用 `geaPluginUpdateStrategy: "managed-suite"`，字段随归档投影并在下载时交叉核对。旧 reader 拒绝新策略，先通过原生更新取得受管桌面及其内置 Host。`suite` 的独立过渡包检查只保留旧协议兼容用途。运行合同见[更新与启动恢复](plugin-update-controller.md)。

metadata 只提供 artifactUrl、已登记 supportedCores、dataCompatibility 和 notes；版本、requires、完整 peer/dependency 图、size/hash 来自最终归档。destination 必须不存在。输出包含 release 文件路径、摘要、preflight 输入与交付清单摘要、目标组合及 published=false。`test:release-contract` 将公开 CLI 的来源、身份和路径回归纳入 `quality:fast --source-only` 与现有 source CI。`release:preflight --desktop --base-tag <tag>` 保留桌面安装包原有版本准备职责。

## 生成发布频道

使用能读取三仓 PR、分支保护和 Actions 检查的 `gh` 登录，从受信的发版工具 checkout 执行 `pnpm release:channel --input /absolute/channel-request.json --destination /absolute/new-output`。请求声明 `channel`、实际旧频道 envelope 的绝对路径 `previousChannel`、绝对路径 `preflightInput`、三个最终 release 引用 `references`、新 `revision`、`issuedAt` 和 `expiresAt`。需要使用桌面 Core 证明时沿用 `--desktop-core-proof`。旧清单、预检输入和发布请求的频道必须一致。

| 目标频道             | 源码准入                                                                                                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-detail-test` | 已进入官方 GitHub `main` 的包可沿用。未合入的包在 `pullRequests` 中按包名指定 PR 号。入口核对同仓 PR 仍处于打开状态且未标为草稿、目标为该仓 `main`、head 等于该包的固定提交，并通过受保护分支要求、GitHub Actions 来源及该 head 的 PR 工作流确认必需检查通过。 |
| `stable`             | 三包的固定源提交分别必须等于各仓当前 GitHub `main` 或是其祖先。                                                                                                                                                                                                |

例如，仅 GEA 使用未合入的候选时，设置 `"pullRequests": {"@cleverc2200/gea-dsh-prototype": 123}`，三包的实际提交和 Core 仍全部填写在 preflight 输入。测试版通过后，只合入选中的 PR，再按正式频道门禁发版。取消测试时保留已发布归档，已装测试客户端需要恢复时使用更高版本的兼容归档。重建若改变归档字节，使用新版本。

频道命令重新执行产物预检和 GitHub 准入，将三个 release 引用的摘要绑定到实际投影的 JSON 字节。它写出目标频道 envelope 和带三仓提交、CI 检查、打包 Core、宿主 Core 和摘要的 `receipt.json`，保留原频道的可选和受管条目。上传由有权限的发布方执行。写入前重新核 PR 与目标频道修订，按回执中的目标文件名和摘要更新。修订已变化时以最新清单重新生成。普通包投影与本地安装验收可以在没有发布权限时独立进行。`mergePluginChannelRelease` 继续拒绝在已标记整组的频道中替换单个公司包。

本地 `test:release-source` 使用真实 tar 和受控 fetch；它验证无签名来源、摘要不符/回退、完整 peers、固定 Core、持久回执与实际 conditional exports。fixture 测试不证明真实 OSS、官方安装器、Native 自替换、发布或业务验收。

## 官方插件页接线与部署输入

GEA client 使用官方既有的 `plugins.detail.actions`、`plugins.detail.badge` 和 `plugins.detail.section` 扩展位，向 Workbench、Manage、GEA 三个 bundle 的详情贡献检查、整组更新、状态与版本；公司 Core 的列表扩展见下文。它等待公开 slots、locale、modules 与 pluginNavigation 服务，不要求额外的 Core 更新 provider。中英文随官方 locale 切换；按钮和状态使用官方公共组件与主题，样式随贡献生命周期装载和释放。非目标 bundle、row 与 item 不贡献内容。Host 通过已认证的 `connection.fetch` 注册 status/check/update/update-all/observed 五个 POST 路由，不另建业务登录权威。普通详情关闭中止本页检查与轮询；已提交更新另持有最长两分钟的客户端观察，到真实待重启、完成、恢复、失败或观察到期时释放，安装仍由 Host 生命周期持有。官方列表、详情卸载等控件继续由官方锁和更新前后的基线检查保护。

每次 GEA client 挂载以新 pageIdentity 调用公开 status，按原 nonce 与真实 Loader 观察合同读取 Host 的持久状态。仅实际进行中或待重启的操作恢复上述有界观察，不重发 check/update；无操作即结束，初始状态读取失败最多尝试三次。新 Host 已装载目标而 client 尚未真实就绪时继续有界观察；合法 observed ACK 后再次读取同一 page 的 status，以 Host 最新状态判断是否完成，原 Host 仍为旧版本时照常提示重启。GEA 自有 shell.overlay 使用公共 Toast 呈现进度、待重启与未确认结果，提供“查看更新状态”及适用的一键重启。“查看更新状态”通过公开 `pluginNavigation.openBundle` 打开生成该提示时绑定的更新目标详情；详情沿用官方返回列表按钮，浮层不承诺重置列表选择；浮层本身不保活轮询。传输失败或观察超时只提示未确认，不修改 Host 状态；只有真实活动状态才能恢复进度提示。

`pluginUpdates` 是可选部署配置，省略或配置不完整时三包状态为 blocked，不使用旧 unsigned 频道、默认生产地址或凭据。有效配置包含 `source`（上述来源配置）、`core`（下面的显式来源证明）、`checkTimeoutMs`（1000–120000）和 `pollIntervalMs`（1000–30000）。本接线只支持 `source.authenticationRef="anonymous"`，认证解析器返回空 headers；公网 OSS origin/prefix 也必须显式填写。已核旧 OSS 匿名读取能力不提供本次频道 URL，仍需部署输入。

`core` 是部署方明确准入的来源记录，包含绝对 `root`、完整 `head`、`version` 与 `{path,sha256}` artifacts。来源记录及摘要由受信部署方提供，Host 不从当前文件自动生成批准摘要。不能把任意配置 head 当已验证来源，也不能把版本相同视为构建来源相同。两种布局共用四个关键公开 SDK 的实际解析及文件校验，覆盖 app-boot、cordis、plugin-manager、atomic-write 的实际 Node import 主导出，以及 plugin-manager/operations 子路径。缺文件、错摘要、缺实际解析或不完整配置均拒绝。

- 源码布局省略 `kind`，或显式使用 `kind: "source"`。Host 核 installAnchor 位于 root、真实 Git HEAD、干净 tracked 源码、CLI name/version，再从该源码读取 SDK 版本。artifacts 使用 root 下 apps、packages 或 vendor 路径。
- 桌面布局显式使用 `kind: "desktop"`。root 指实际 app.asar 或同布局的部署根，不要求 Git。Host 核顶层 package.json 的 `@deepseek-ai/dsh-desktop`、version、dshBuildCommit 与 `dshBuildDirty: false`，再核 dsh/package.json 的 `@deepseek-ai/dsh-desktop-runtime` 与 version。安装锚必须等于该 runtime 下的 dsh/node_modules/@deepseek-ai/dsh/package.json，并匹配 CLI name/version。四个关键 SDK 必须实际解析到该 runtime 对应包，磁盘 manifest 与解析缓存的 name/version/exports/main 一致。完整 SDK 版本表来自受摘要保护的 runtime dependencies，并逐包核安装 manifest 的 name 与 exact version。

桌面 artifacts 还必须包含 package.json、lib/main.js、dsh/package.json、CLI 安装锚 manifest、dsh-desktop-host 的 package.json 与 lib/index.js，以及四个关键 SDK 的 package.json。每个路径核实际文件范围、唯一性与摘要；SDK 条件导出按 Node import 条件选取，不能用未加载 default 的摘要替代实际入口。这里只验证明确批准的安装材料，受信 owner 构建与装配记录、实际进程及 Native 接收仍各自留证。

Host 证明来自公开 Loader 的唯一启用 entry、ACTIVE Fiber、实际 import namespace 与 callback 一致，以及该 namespace 的 `pluginPackageVersion` 编译常量。client 读取公开 `ctx.modules.loadCache` 的 materialized exports，核 ACTIVE Fiber/callback，再读取相同编译常量。`desiredArtifactRevision` 只绑定当前公开 graph；它不证明 cache 实际加载了该修订。报告是已认证受控 client 的观察，不是远端密码学证明。Host 严格解析报告，绑定 process/page/nonce 和过期时间，再核自身 ACTIVE 版本及当前目标 graph；任意 `{kind:"active"}`、旧 process、错误 nonce、版本或目标修订均拒绝。03 的持久回执只在真实新 Host 进程与匹配 client 观察成立后完成；缺证明保持 pending/unknown。详情分别呈现 Host 与 client 实际观察版本，缺失观察显示未确认。

`waiting-lock` 显示等待其它插件操作；安装、验证、待重启、失败和 unknown 使用 Host 的实际状态。安装与旧回执处理见 [公司三包更新](plugin-update-controller.md)。

## 分层验证

`test:plugin-updates` 使用 `GEA_PLUGIN_UPDATE_SDK` 的绝对路径运行固定官方公开安装/锁源码合同、Host 路由与恢复回归、真实 pnpm 临时 profile 安装，以及实际生产构建的 client 在官方 Slots/Renderer 下的浏览器行为。浏览器测试检查已构建 `lib/client.js` 的依赖装载、按钮、错误、待重启、关闭/重入、样式及 effect 释放。来源使用无签名频道与临时 TGZ，网络读取由受控 fixture 提供；安装使用官方 `runProfilePnpm` 与项目锁定的 pnpm 实际执行。新子进程通过公开 Host Loader、clientModules graph 和实际 client factory 证明新版本加载。会话保全回归使用固定 Core 的 JSONL 持久化服务创建历史事件，在整组安装、恢复和新进程核验后重新读取并对照原始文件字节与逻辑事件。原有故障恢复、锁冲突与 unknown 合同保留。

普通 CI 的受影响集合登记实际安装和浏览器测试；`typecheck:plugin-updates` 核未修改 SDK 的现有详情接口，不要求另一个 UI 候选。完整发行图校验和来源准入继续由普通包/发布入口负责。局部通过不代替远端完整 CI、Native、Windows 或业务验收。

验证明确批准的安装版时，将 `GEA_PLUGIN_UPDATE_DESKTOP_PROOF` 指向上述 `kind: "desktop"` 证明 JSON 的绝对路径，执行 `test:plugin-updates:desktop`。该独立验收入口要求调用者事先准备受保护的安装布局或只读快照；不会发现、复制或修改当前 App。它使用同一 Host 路由、实际 packaged SDK runner、真实 pnpm 与新子进程 Host/client 观察，并验证下面的 desktop release 准入。它不属于冷 CI 的默认输入，没有证明文件时立即失败，不静默跳过。

## 为已批准 desktop 构建生成 release

`create-plugin-release.mjs` 默认继续只接受已登记源码 Core。若要为明确批准的 desktop 构建准备本地 release，可加 `--desktop-core-proof /absolute/proof.json`，并使用 `node --expose-internals` 启动该命令。`release:preflight --input ... --desktop-core-proof ...` 与投影 CLI 复用同一 Core reader 与固定工具 SDK 的公开包解析器，验证安装布局、摘要与 SDK 解析；不会执行证明根内的代码。metadata.supportedCores 中额外的构建必须与验证返回的 head/version 完全匹配。普通来源登记、完整归档图和任意 head 的拒绝保持原规则；同版本不等于同构建。

输出仍是本地 release JSON 与 `published: false`。频道部署、正式 OSS、当前客户端安装、Native 和业务验收需要各自的有效输入与验收记录。

旧单包频道仍可读取来源和展示缺失原因。新版 Host 要求三个引用组成完整目标，引用不齐时阻止整组安装，保持现装版本。

## 官方 Core 桌面包的公司包装

`desktop/official-branding.mjs` 在官方 electron-builder 配置上恢复 GEA Desktop 名称、App ID、Dock 图标及应用内图标资源。公司欢迎页只调用官方已有的工作台入口，不提供 DeepSeek 账号或 API Key 入口；未登录的桌面客户端打开 Workbench 现有公司扫码页，身份仍由 GEA Host 确认。保留官方运行时布局和校验回调，不修改 Core 源码。Core 的 About 内容仍由官方实现持有。

换装后由随包的更新适配命令调用 `desktop/configure-official-updates.mjs`。命令要求退出客户端、使用目标 App 的 Electron Node、匹配已安装三包版本，并通过原 Core reader 和发行来源检查；只替换原配置中的 Core 证明。来源、其它配置、WeKnora 和既有安装回执保留，原配置及回执先保存到 profile 的 `gea/plugin-updates/core-switches/`。同版本但不同构建仍分别验明，不添加任意构建回退。

旧版首次安装留下的裸 `installing` 回执，仅在它明确列出完整三个公司插件时接续。接续取得原安装与 profile 锁，拒绝活动或不明包进程及待重启更新，先保留中断回执和当前配置，再通过官方包管理器补齐内置三包。三包的实际版本与应启用的 bundle 均确认后才发布完成回执；原有禁用选择、其它配置及会话保留。未知或明确失败的安装记录继续按原恢复规则处理。

## 从要求签名的旧 GEA 迁移

旧 GEA 仍会拒绝无签名 envelope。部署本次改动时，先用原签名发布工具及现有受信密钥发布包含本改动的过渡 GEA；用户通过原更新入口安装并重启后，新 GEA 可继续读取原频道，也可读取后续无签名频道。旧用户仍需升级期间，保留能提供过渡包的签名入口；直接去掉线上签名字段会阻断尚未升级的用户。

此次改变只取消频道发布者的密码学身份认证。HTTPS allowlist、release/TGZ hash、归档/manifest、时间、revision、版本高水位、安装与兼容检查继续执行。控制 OSS 写入权限的人可以发布可被新 GEA 接受的清单，清单及包同时被替换不能由摘要检查识别发布者。旧信任回执、用户配置与会话原样保留。代码合并不自动修改线上频道或现装客户端。
