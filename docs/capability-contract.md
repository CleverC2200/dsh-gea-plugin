# 当前能力声明与受控执行

## 普通会话与运行态诊断

GEA 在模型步骤按实际 Core 会话预设限制受控业务工具。普通预设可加载规则 Skill；当前预设声明可用的受管 Cube 来源，或个人 Agent 显式引用一个可信已安装 Cube 来源时，可发现服务端为该 Consumer 授权的通用 MCP 查询工具，包括 Cube 与知识库。智能编排保留 `auto-negotiation` 预设，通过 Manage 受管来源以 `workbench` 编码发起模型及 MCP 请求，独立查询无需绑定页面。来源必须已安装、启用且无错误；来源失效、身份变化或引用撤销时，同时限制模型工具清单和直接派发，取消所属在途请求并拒绝迟到结果。官方通用工具和用户独立 MCP 保留。直接派发仍按原业务 guard 校验，角色名称与子智能体 persona 不授予 Consumer 身份；个人引用由 GEA Host 反查来源 owner 和 Consumer，不接受用户填入 Consumer、Token 或网关地址。页面工具还要求同会话当前页面身份已绑定，界面菜单可见不能代替页面绑定。

`gea_runtime_diagnose` 是所有会话可用的只读诊断工具。只返回当前调用 Agent、实际 preset、父会话 ID、资源安装及启用状态、声明 Consumer、页面是否绑定、登录布尔状态、工具名称和最近最多20条工具错误码。它不读取配置或凭据，不返回业务正文、工具参数或历史问题，不请求业务接口或模型。`businessAuthorization=not-checked` 明确保留服务端授权未核结论。无调用 Agent 与无业务预设仍保留 `GEA_BUSINESS_PROFILE_REQUIRED`，错误说明分别给出调用归属缺失与预设身份缺失；未绑定页面给出 `PAGE_NOT_BOUND` 原因。

独立 MCP 的结果保留独立来源与原 GEA 失败，不能据此宣称页面确定性计算或 GEA 授权恢复。当前诊断工具和离线/Core 检查不证明同事电脑会话或真实模型行为通过。

能力形状定义在 [contract](../src/capability/contract.ts)，装载由 [readPluginContract](../src/capability/declarations.ts) 校验，[registry](../src/capability/registry.ts) 管本 Host 安装能力。页面、Skill 和能力声明不授予服务端业务权限。

## HTML 声明输入

订单工作台的 `gea_order_amendment` 固定读取仅向实际 Consumer 为 `order` 的会话开放，并复核 Manage 资源、身份及取消代际。参数限 OMS 新增日期范围、基地、汇总/明细和页码；Host 仅执行已安装页面的 `workbench.amendment.summary`、`workbench.amendment.details`，不接收模型 SQL、Consumer 或网关地址。查询声明须携带 `quantity-nonnegative-no-lock-v1` 合同；旧包拒绝计算。分子仅客户要求改单量≥0时合计绝对数量差，分母为完整有效商品数量；不按订单张数，不加锁定期或改单时间条件。分页明细不代替全量汇总，失败不回退 Cube；执行中身份、资源或配置变化时拒绝迟到结果。

默认智能编排 `auto-negotiation` 的已启用受管 `workbench` 来源可读取已安装的固定库存查询：分仓库存、目标及补货沿 `gea_branch_inventory`；当前缺口沿 `gea_current_shortage` 并明确基地或分仓范围。只复用 SQL 定义，实际委托始终使用该会话的 `workbench` Consumer，不借用页面 Consumer，不扩大服务器行/字段权限，也不回退 Cube 重算。来源撤销、替换或身份变化会取消在途读取；普通会话与个人 Cube 引用不因此获得固定库存工具。

当前 [HTML 装载入口](../src/html-plugins.ts) 要求安装包明确提供 page/capability 分离声明，以及 Manage 的 Agent 资源贡献。`plugin.json` 声明如下引用，文件必须位于该安装目录内：

```json
{ "declarations": { "page": "page.json", "capability": "capability.json" } }
```

| 事实                  | 当前来源与条件                                              |
| --------------------- | ----------------------------------------------------------- |
| 模块、页面与 Consumer | plugin.json 的实际安装元数据，pageIds 与页面声明完全一致    |
| 页面 surface/protocol | page.json 明确声明，当前协议为 self-report                  |
| 数据 tables/rules     | capability.json 提供，不扫描 HTML SQL、DOM 或 Skill 正文    |
| 能力 enabled          | capability.json，缺省 true，非布尔值拒绝                    |
| maxEffect/layers      | 明确能力声明，不能超过安装模块允许的影响等级和层            |
| Agent prompt/Skill    | Manage 从安装资源管理，不由页面或 GEA Client 建另一目录权威 |

HTML 的 `gea-html-v2` 当前只接收只读模块，不能通过声明升级成 draft、submit 或 approve。MCP 的 provider/transport/contract 与 AGENT Consumer 必须匹配；真实模块的 MCP 声明为 governed-sql-read，mock 模块的能力列表为空。`contractFromPlugin` 只提供已校验安装元数据的基础形状，缺声明不会沿旧路径自动派生。

缺文件、路径越界、缺页面引用、Consumer/协议不匹配、非法等级、重复模块/surface/page ID 都拒绝。诊断保留来源路径，重复项说明双方来源；解析失败不回退旧协议。资源与页面生命周期、取消和 owner 释放仍沿 Workbench/Manage 的公开入口，GEA 只提供业务 grant 和执行条件。

## 可见、启用与身份

GEA Client 的 `businessAccount` 与 `geaIdentity` 共用一份 Host 只读投影。`status.environment` 是当前环境，`status.environments` 是部署已配置的可选环境，不含地址或凭据。工作台把用户选择传给 `startLogin(signal, environment)`；GEA Client 只调用现有 `login/start { environment }` 并刷新 Host 投影。环境切换、清除旧身份/二维码和取消旧代际由 Host `loginStart` 统一执行，客户端不另建环境切换或登录权威。`/api/gea-html/identity` 的环境列表变化会通知投影订阅者，取消或被新读取取代的响应不能覆盖当前投影。

普通插件的空设置采用 `desktop/company.config.json` 已登记的正式/测试地址，默认正式。Host Config 保留显式 `environment` 和 `geaEnvironments`；自定义单地址且没有环境映射时仍只提供该环境，不将用户配置改到公司默认端点。

Workbench 读取 `page.json.visible`，只控制目录和菜单。隐藏页面保留安装、声明与原 Session 归属，不等于停用能力。

`capability.json.enabled=false` 仍保留静态页面，将禁用状态传给 Manage，并拒绝资源选择、受管读取、页面动作和引用捕获。重新启用沿原 owner，不新增登录状态、Session 格式或第二配置平台。

原生销售沿 `workbenchCapability.enabled` 提供同一启用事实，缺省启用；`analysisAgentCode` 映射到实际原生合同，不是 SQL/MCP 例外。空注册表和未登记 Consumer 拒绝，不恢复历史名单。

真实入口在认证、委托或传输前检查合同。禁用返回 `GEA_CAPABILITY_DISABLED`，mock 合同返回 `GEA_CAPABILITY_MOCK_ONLY`，未登记 Consumer 返回 `GEA_PLUGIN_CONSUMER_NOT_ALLOWED`，影响等级或层不符返回 `GEA_CAPABILITY_EFFECT_NOT_ALLOWED`。这些结果不能代替服务端业务授权。

Manage 的当前安装与启用状态在模型步骤和工具派发前重新核对；GEA direct provider 也受当前资源保护。身份切换使旧请求失效。mock 页面可沿原 view/context/reference 行为运行，禁止真实 SQL、MCP、模型和业务写；模拟来源不伪装成真实授权。

## 验证与历史

能力合同、声明、取消、mock/disabled 执行的现有测试分别位于 `tests/capability-contract.test.mjs`、`tests/split-declarations.test.mjs`、`tests/mock-validation-execution.test.mjs` 和 `tests/disabled-model-resource.test.mjs`。按每次有效输入与 evidence 记录结果；本地合同不证明 Native 或真实服务验收。

[原能力文档](history/capability-contract-pre-agent-environment-04.md) 按清理前基线保留原字节，其中自动派生、DOM 扫描、旧 adapter 与兼容接入的描述是历史，不作为当前支持行为。公共类型、业务 Prompt/Skill、runtime 字符串和执行规则未由本次文档/注释清理修改。

## HTML Agent 配置查询

当已安装 HTML manifest 声明 `sqlConfig: "sql.config.json"` 时，所属页面的 `readSql` 只接受 `{ queryId, parameters }`。GEA Host 校验同目录配置的 Agent 标识和参数，从配置解析 SQL 或固定 Cube 查询，并使用该页面声明的 Consumer 与统一业务身份执行。Cube 通过已授权模块 MCP 调用，页面不能提交成员、路由或任意查询；单月参数绑定为该月实际日期范围，分页、缺值及 partial 状态保留。页面提交 SQL、Consumer 或数据源等额外字段会被拒绝。没有 sqlConfig 的旧页面继续使用原有接口。

配置查询的 LIMIT/OFFSET 和配对计数由配置负责，Host 不叠加请求级分页。返回权限列和结构化失败保留；取消、身份变化、未发布资源和权限拒绝不触发直连回退。配置注册并不代表源表字段已发布或已获用户权限。五个页面及验证状态见相邻 Workbench 的 `docs/unified-gea-adaptation-20261019.md`。

## 当前订单与缺货独立问数

`gea_current_shortage` 只对基地、分仓、全链及产销协同的可信 Session profile 开放，不依赖页面绑定，也不打开模型自由 SQL 开关。Host 从实际 Session 决定 Consumer，解析对应已安装页面的 `current-shortage.summary/detail` 固定配置；调用者仅提供基地名称、分仓编码、SKU、品类和明细页码。业务身份、已安装启用状态在执行前后复核，身份变化或取消不发布迟到结果。

此入口复用页面 SQL 和同一网关授权，不查询 Cube、不用本地库回退。完整范围汇总与地点+SKU分页分别声明覆盖范围；缺少返回列、异常行或不完整页不能转成零值。共享库存缺口不能分摊为订单缺口或影响订单数。旧 Skill 的 Cube 说明继续适用于其它已发布指标，当前订单及缺货的固定入口由 Host 提供明确路由，不覆盖用户自定义提示词或 Skill。

## 分仓 DMS 专用动作

分仓页面通过部署显式配置的 `dms` 用户映射开放专用暂存与免登 grant；不修改通用 HTML 工具的只读 maxEffect。凭据、当前身份复核和持久提交回执由 Host 管理，当前页面 owner 取消会撤销在途调用。协议、配置与未知结果处理见 [分仓 DMS 对接](dms-branch-integration.md)。

## 基地库存 SAP 状态

基地库存的 `sap-freeze-status` 页面能力按当前会话的受控库存查询结果授权。页面只传基地和 SKU。Host 核对当前页面 owner，按基地映射 SAP 工厂，逐工厂返回已确认状态、查询失败或服务未配置。查询与库存清单独立完成，页面切换时取消在途请求。

通过受保护的 Host 配置提供 `sapFreezeStatus.production` 和 `sapFreezeStatus.test`。各环境分别填写 `p01`、`p99` 的 `queryUrl`、`username` 和 `password`。配置项仅供 Host 使用，发布包和页面不携带凭据。

正式环境按插件内置的基地和 SKU 组合与当前会话可读取的库存明细取交集。清单、状态查询和变更均需匹配正式账号名单并通过 GEA 的 `gea:sap:material-status:operate` 权限校验。缺少配置时不会回退到全量候选。每行同方向操作合并确认，按工厂分别提交和回查，没有跨工厂事务保证。

测试环境可通过 `mode: catalog` 使用本地产品清单，或通过 `mode: turnover` 使用原星期门槛。测试环境沿用本地 `operators`，身份键为序列化后的 `[环境, 租户 ID, 用户 ID]`。仅配置了同系统 `updateUrl` 的工厂才提供操作。更新前确认当前 SAP 状态，提交后回查，失败时由用户重新查询。默认部署可只配置查询权限。

## 基地看板 AI 洞察

基地库存页面的可选 `insight` grant 只执行一次无工具的大模型生成。模型沿 `gea-analysis` 和当前页面 Session 的 `base-safety-stock` 路由；调用和成功缓存命中均复核启用资源、Consumer、身份与 view 权限。提示词由已安装 Workbench 包的 `inventory-aqkc/insight-prompt.md` 提供，页面不能覆盖。数据作为独立消息证据，模型不获取业务写入工具。

仅完整成功结果在内存缓存20分钟，键绑定身份、会话、Consumer、模型、提示词原文和完整证据，最多100条；显式刷新绕过旧结果。来源撤销、页面关闭或身份切换取消生成，失败与截断结果不缓存；不将固定规则文案伪装为模型输出。该能力需要相应 Workbench 页面桥接口，旧页面不触发调用；本地测试不代表已安装客户端完成模型验收。

分仓业务入库通过部署显式启用的 `fcStorage` 专用 grant，页面只可调用计划、周期、提交事件三个固定业务操作，不开放任意SQL，不改变通用HTML只读声明。Host持有凭据、数据源、可信用户和分仓授权，调用独立的 `/ai/sql/execute`，该接口能力必须由服务端单独授予。拟建表、字段和尚未启用的边界见 [分仓入库清单](fc-storage/README.md)。

分仓DMS暂存的 `dms-direct` 预检不依赖上述业务写库grant；订单经现有专用DMS能力直接发送，当前账号身份、分仓收货关联与Host持久防重保护保留，通用HTML工具仍只读。

库存只读 SQL 的成功缓存按当前身份代际和完整查询参数隔离：`branch-inventory` 为5分钟，基地及全链保持20分钟，命中不续期。普通页面连接更新不等于显式刷新；页面取消仍终止最后一个订阅者的在途请求，身份变化、Consumer 撤销、显式刷新及字段裁剪继续按原合同处理，空快照和失败不作为完整结果缓存。

订单工作台准交率的独立回源使用只读 `gea_order_ontime`，仅对已启用的订单工作台资源和 `order` Consumer 开放。查询读取已安装 Workbench 的固定汇总或分页明细 SQL，与看板共用执行单到货及18/12小时时限判定；完整分母包含待判定单，直接返回分子、分母、已判定、待判定和已确认逾期计数。模型仅提供日期、基地、视图和页码，不能传入 SQL 或改换 Consumer；身份、资源撤销及查询合同变化会终止结果，不以旧 Cube 或样本率替代。

## 大日期库存取数

`aged-inventory` 使用登录账号通过 GEA MCP 网关发现 OpenBKN 工具。正式环境来源为 `2130245400285147137`，测试环境为 `2127630149952188417`。切换身份后重新发现，不回退到本地 MCP。

普通问答通过 `gea_aged_openbkn` 调用授权范围内的对象查询工具。完整报告由插件内置脚本执行，需要 Python 3、对应业务资源及网关授权的 `bkn_start_interaction`、`run_cypher`、`bkn_finish_interaction`。取证脚本使用 `aged_product_handsmade`，问答工具不接受任意 Cypher。缺少报告工具时提示缺项，仍可使用已授权的问答工具。

### 基地周转日批模式（待配套切换）

正式库存页通过 sap-freeze-status 申请日批清单。Host 仅向当前已授权页面返回允许基地内的物料，保存本轮可操作工厂、产品、批次、行版本和操作方向。sap-freeze-change 必须命中本轮授权，服务再次核对权限与 SAP 状态。日批锁定时清除页面授权，不返回旧批次。其他来源的 04 只读。页面不能提交日批触发命令。此模式要求 Workbench 和预警代理同时支持日批，预警代理的 PostgreSQL 配置与 SAP 凭据不随客户端交付。
