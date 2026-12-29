# GEA 身份、资源与执行链

本页按当前 checkout 的源码组织执行入口；工具名、策略常量、预算和配置形状以链接源码为准。页面、资源和持久 Session 的职责从 [README](../README.md) 与各 owner 的现行合同读取。在插件拆分项目中核分析发起/业务提单时，读该项目根的 `docs/agents/GLOSSARY.md`。源码存在不证明当前窗口装载、服务端部署或实际业务验收。

## 身份与执行前置

[业务目录](../src/host/navigation-catalog.ts) 只在登录用户的 market 清单中补充纯对话入口。Host 根据非模拟、已启用且无页面的业务能力匹配 Consumer，核对受管 Prompt 资源、已注册业务身份和 Core 预设。只有唯一可用的匹配项才返回 `conversationPreset`。不接受服务端指定本地预设，不从显示名称或个人 Agent 推断身份。工具执行仍需当前业务授权。

订单履约的可信预设为 `gea-html-inventory-orderfulfillment`，Consumer 为 `order01`，Skill 清单与 Manage 安装声明一致。页面通过命名查询接入当前用户的 GEA 委托；本地数据库预览不证明用户权限，也不作为正式入口的拒权回退。

订单飞书确认的专用 workspace 端口支持读取后端人员目录及显式提交收件人，创建和人员搜索均重新取得当前身份的 order01 委托。最多十个收件人，测试处理人必须在收件人中；后端再次核租户、飞书映射和实时 GEA 查看／处理／测试能力，正常模式拒绝覆盖订单销售。页面不能传应用、群、权限、SQL、路由或测试开关，也不能通过此端口执行销售决定或 OMS 操作。身份取消后不能发送或发布旧结果，未知写入结果不自动重试。

同一订单端口的 settings_get、settings_save 分别映射固定的 settings/get、settings/save 后端路径。仅接收两个推送开关、满足率阈值、提醒小时数和预期版本；规则在身份握手之前复制并校验，读写都重新取得当前委托。页面不能指定租户、规则所有者、调度器开关、接收人或 SQL。保存超时或结果未知不自动重试，需重新读取后台版本核对。

订单履约入口在未显式配置开关、实际地址与公司配置中当前环境的地址一致时默认可用：production 对应正式地址，test 对应4443测试地址。显式 false 继续关闭入口，其他地址或环境与地址不匹配时不采用此默认。入口可用不授予权限或开启推送规则，读取和保存继续经过当前登录身份、order01 委托及服务端能力校验。正式地址的本地测试使用模拟服务，不代表已验证生产权限、部署或实际推送。

[Business](../src/host/business.ts) 持有唯一 GEA 身份、环境、凭据和登录代际。[client](../src/client.tsx) 发布一个 [只读身份 reader](../src/business-identity-client.ts) 与账户动作；Native、HTML 和账户呈现消费这个投影。读取故障保留最后确认身份，不把未知或读取失败当作主动退出。

[业务身份](../src/host/business-identity.ts) 从 Core Session 实际 preset 与 Manage 当前安装、启用状态重新核业务资源。选中的可信 profile 决定 Consumer 和明确跨 Consumer 路径；Skill 或页面可见不能授予 Consumer。真实业务工具的 `toolConsumer` 要求可信 profile。通用模型目录、默认模型信息与无可信 profile 会话使用共用 `workbench` 模型路由；明确指定业务预设的模型发现和推理继续使用该业务 Consumer。页面 Consumer 不改变模型身份。Host 模型执行和 Prompt runtime 消费同一选择，普通 Session 的业务工具仍由 `toolConsumer` 拒绝。拒权后不能换 Consumer、模型、模块或任意传输绕过。身份变化取消旧请求、失效旧 grant；用户 Core Session、历史与草稿保留。

客户库存页在为 `customer_inventory` 建立 Gateway 委托后，通过当前用户解析工具取得并核对角色/范围回执；回执必须同时匹配用户、会话、对话和 Consumer。`/api/gea-html/identity` 仅投影角色和 `regions`、`provinces`、`customerCodes`、版本/失效时间，绝不投影委托 token 或原始回执。缺少 `customerInventoryScope.status="granted"` 时范围为未配置，不得把页面角色标签解释为全量数据权。受控 SQL 的实际行级授权仍由 GEA Gateway 按当前委托执行，页面展示或筛选不构成授权。

账号密码登录区分 HTTP 状态和业务结果。登录接口的业务码 500 表示认证被拒，412 表示图形验证码无效，428 提示改密。HTTP 500 和验证码服务的业务码 500 提示服务不可用。客户端不透传认证响应正文。

桌面账号密码登录由 [LoginAccounts](../src/host/login-accounts.ts) 按系统用户、运行目录、环境、GEA 地址和精确登录名分别记忆。索引和各账号密码通过 [系统存储](../src/host/remembered-login.ts) 分开保护。旧单账号可继续使用，首次认证通过后绑定用户 ID，再移除旧项。服务端确定本次租户，同一用户换租户重新获取授权，已绑定的用户 ID 变化则要求核实并移除旧项。

挑战仅提供账号、密码可用状态及本次选择标识。Host 校验当前挑战、账号、版本和新验证码后只读取选中项。认证拒绝或要求改密暂停本条复用，验证码和服务异常不改密码。登录成功才按本账号选择更新。主动清除无需在线，失败的清理下次重试。普通退出保留记忆，退出并忘记单独报告本地清除和远端注销结果。共用电脑模式经确认清除当前运行目录下各已配置环境的记忆，禁用本机记忆和桌面登录快照恢复。密码不进入身份投影、接口日志或登录快照。

登录环境只接受 [Host 配置](../src/shared/environments.js) 已登记的名称；client 通过 `businessAccount.startLogin` 将所选名称交给 Host，切环境会清旧二维码、凭据、预览并取消旧身份任务。只读投影同时提供当前环境与可选环境清单，端点/默认值从 [Host Config](../src/host.ts) 和公司产品配置读取，不从浏览器标签推断。

[能力声明](capability-contract.md) 定义模块可用、影响等级与 mock 边界。GEA 使用 Workbench 包登记与 Manage 资源入口，不扫描 HTML SQL、DOM 或 Skill 正文来派生权限。

[GatewayRequests](../src/host/gateway-requests.ts) 集中 GEA envelope 请求的身份代际、取消、超时、请求标识与读取处理。Business 保留登录权威和精确数字解析；模型凭据、通知与审批保留各自错误码，Gateway MCP 握手继续按独立协议校验。请求结束及正文读取后重新核原身份，旧身份迟到的 401 不得清除新登录；取消和超时分别报告，不包装成网络失败。

[DeploymentTransport](../src/host/deployment-transport.ts) 在实际发送处按当前身份环境约束能力目标与凭据，普通调用和日志重放共用。GEA 与 DMS 使用对应环境的目标；记忆允许共享部署，继续携带原身份环境并保留原数据归属；独立模型使用当前代际的 GEA 凭据领取结果，不继承 GEA 登录令牌。预警调度目标由 Host 的 `warningSchedulerEnvironments` 登记，自定义 GEA 部署缺少对应目标时拒绝调度，不回退公司目标。日志保留脱敏后的真实 origin；登录环境标签不表示后端数据环境已被验证。

模型请求的 `modelRequestTimeoutMs` 表示空闲间隔，默认 300000 毫秒。完整 SSE 事件和注释心跳都会续期，客户端不设模型请求总时长上限；已有显式配置值仍优先。聊天与 `model/advice` 共用[模型适配器](../src/host/gea-model.ts)的空闲生命周期，用户停止与身份切换继续取消在途请求。

## 页面与独立查询

客户库存、订单工作台和订单履约页面复用 `InventoryReadCache`，与全链路、基地、分仓相同：仅在当前 Host 身份代际内存中保留成功结果，固定20分钟到期，不写浏览器或磁盘。页面切换仍重新核当前 grant；缓存键区分 Consumer、查询模式、SQL、参数及旧接口页码/形状。主动刷新通过 `cacheFreshAfter`（配置查询为 `freshAfter`）绕过旧结果；退出、切用户或环境沿原身份代际清除。报表读写和右侧独立问数不使用本次新增的页面缓存。

| 行为                             | 责任与一手入口                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 页面打开、目录、动作、引用与恢复 | 同组 [Workbench 合同](../../dsh-agent-workbench/docs/workbench-contracts.md) 和 [呈现恢复](../../dsh-agent-workbench/docs/presentation-recovery.md)；GEA [HTML adapter](../src/html-plugins.ts) 提供当前业务 grant |
| GEA 模型与业务工具               | [Host 注册](../src/host.ts)、[业务工具](../src/host/agent-tools.ts)；[标准能力边界](business-standard-capabilities.md) 保留官方 general tools 的原策略                                                             |
| Gateway 会话与 MCP               | [统一会话握手](../src/host/gateway-session.ts)、[MCP 传输](../src/host/gateway-mcp.ts)、[MCP client](../src/host/gateway-mcp-client.ts)；保留原拒权码、HTTP/JSON 失败、路由与 Consumer 校验                        |
| 受管 SQL                         | [查询入口](../src/host/plugin-query.ts)、[物理额度](../src/shared/sql-read-limit.js)；实际端点和分页计数由源码定义                                                                                                 |
| 证据与取消                       | [证据归属](../src/host/prompt-execution-state.ts)、[隔离取消信号](../src/shared/transport-signal.ts)；保留部分、失败、unknown 与来源范围                                                                           |

环境自查的 `businessProfileDeclared=false` 不单独表示业务工具不可用：个人 Agent 可通过已选 GEA 工具来源接入。`independentQuery` 只报告当前本地接入条件，并明确独立查询不要求页面；`recovery` 按当前身份与来源提供恢复引导。服务端授权仍以实际调用结果为准，自查的 `businessAuthorization` 保持 `not-checked`。

独立业务查询不要求先打开页面。页面动作仍只消费当前页面声明；Native 审批与 HTML 只读能力分别按原合同执行。页面的 view 或 draft 回执不等于真实业务保存/审批成功。

绑定客户库存页面时，新计划表 Cube 模型 `agents_scm_cust_plan_order_analysis_d` 及其 View `cust_plan_order_analysis_qa`、旧库存模型及其 View 共用页面交集：以 `stat_date` 的同日起止 `inDateRange` 限定页面 `inventorySnapshot`，以 `cust_code` 的 `equals` 多值集合限定完整 `filteredCustomerCodes`；超过100个客户时拆为每组最多100个的等价 OR，整体追加为 AND 条件并保留调用者原筛选。调用者明确请求的日期区间与页面日期不相交时，返回 `GEA_PAGE_SCOPE_DATE_CONFLICT`，不执行查询，也不据此推断历史源表无数据。页面接收时间仅用于区分页面观测，不代表数据库不可变版本或 Cube 查询版本。缺少快照、客户集合为空或页面 owner 失效继续拒绝；不修改 Consumer、服务端授权、字段权限或其他模块的范围规则。

Native 页面授权与当前页面身份投影属于同一个 grant。打开时建立投影，当前 owner 上报可见上下文时刷新，关闭或身份撤销时释放；旧 owner 的刷新和释放不能覆盖新页面。模型只获得该页面声明的动作工具，Native 使用 `gea_workbench_apply`，HTML lease 使用 `gea_page` 读取，以及目录声明的 `gea_plugin_page_apply` 视图动作。没有页面绑定时，`gea_visible_workbench_context` 返回安全的不可用说明，不推断页面或数字。 页面读取保留 focus 摘要、来源及实际覆盖范围；同页同焦点再次调用仍返回当前内容。页面身份 TTL 和 owner 撤销继续生效，工具不再以问题词表或重复窗口决定是否读取。

知识目录、问答及 LightRAG 退场合同见 [知识 MCP](knowledge-mcp.md)。知识工具不要求配置 Cube 来源；未配置 Cube 来源时不注册或调用 Cube 工具。

Cube-New 的来源由 Host `cubeMcpCodes` 分别登记生产与测试环境。公司默认值从 `desktop/company.config.json` 读取，仅使用当前环境的已确认来源；缺少配置时不开放查询，也不回退旧 Cube。GEA 登录、业务页面和持久会话继续保留。

个人 Agent 在现有配置页的 MCP Tab 选择 `GEA Workbench` 共用来源，也可保留既有可信 Cube 引用；所有个人模式的 Cube 和知识库调用统一使用 `workbench` Consumer，业务预设保持原编码。共用来源只提供工具，不发布额外预设或覆盖模式的提示词与 Skill。每个模式仅保存一个来源 ID 与启停。Manage 将引用声明挂入实际 Core 预设 revision，GEA 用公开 `serviceFor` 读取当前 Session 及其子 Agent 的原声明，再复核当前关联、插件 owner 与身份。该引用只开放当前会话获准的 MCP 查询工具，不安装业务 profile，不授予页面动作或业务写入。插件来源只允许启停；显式复制为个人 Agent 只复制获准的提示词、Skill 与 Cube 引用。

发现与调用共用 [Cube 准入](../src/host/cube-access.ts)。关联停用、删除或来源撤销立即刷新 schema mask 并取消在途调用；返回前比较完整身份与 owner 归属，相同 Consumer 的新 owner 也不能接收旧结果。原生 v2 工具 schema 与首轮 publication 等待保持。

收到新问题时，GEA 按发起会话的 Consumer 刷新网关授权，从 `tools/list` 的各页读取 MCP 来源、工具名、说明和输入 schema。Manage 按会话过滤可见工具和直接调用。刷新失败的会话撤下旧工具，其他获准会话继续工作。客户端不按固定工具名称筛选通用 MCP。明确声明非只读或破坏性的工具不挂入查询通道。

新工具沿服务端返回的来源与原名调用，成功时保留 MCP result，错误按原协议处理。Cube 与 WeKnora 的专用方法仍校验来源、参数及结果，OpenBKN 保留独立业务入口。GEA 根据发起调用的真实 Core Session preset 选择 Consumer，每次调用重新校验身份、业务资源与执行归属；业务 arguments 不能指定身份或路由。旧 `gea_gateway_catalog`、`gea_cube_query`、`gea_module_mcp` 不再注册，旧成员索引、查询拆分、修参和结果分段适配退出运行时，历史回归材料留在 `tests/fixtures/retired-query`。

`inspect_cube_model` 返回服务端原始说明，包括 View 的 `aliasMember`。客户端不再二次投影目录或替服务端判断成员发布。`query_business_data` 原样传递 `action=query`、`response_mode=inline_complete` 和具名查询；业务参数及容量约束来自当前 `tools/list` Schema，不写死旧的8条/1000行上限，也不补默认 limit。

查询入口检查度量、维度、时间、分段、嵌套筛选和排序的成员引用是否带完整前缀。裸字段在发送业务请求前返回 `GEA_CUBE_QUERY_MEMBER_REQUIRED`，提示按实际 `aliasMember` 修正；客户端不补前缀或推定 View 映射，成员存在性与授权仍由服务端判断。响应合同失败保留 `GEA_CUBE_NEW_*` 错误码，列出不符合约定的字段，当前查询保持失败；后续独立查询重新核对授权，不设置通用停轮。

查询优先消费本次响应的 `structuredContent`；只有文本能力时选择一份业务 JSON，不拼接说明文本，也不合并两份 rows。直返路径不调用 `resources/read`，不要求 URI、有效期或制品 SHA。原始金额、大整数、编码字符串、null和零值保持；结构化结果再序列化时保留原始数字词法形式。

当前客户端按实际交付路径校验。直返必须具备与请求对应的具名数据集、执行数、`rows`、一致的 `rowCount`、列声明和数据状态；`offset/totalRowCount/hasMorePages` 必须存在并相互一致。直返允许缺少旧交付标记 `complete/hasMore`，保留原始缺省，不补为 true/false。标记存在时必须为 `complete=true/hasMore=false`，显式截断或无效标记仍拒绝；`deliveryMode` 或拿到 rows 单独不足以证明结果有效。

`hasMorePages=true` 保留业务未读范围，下一页仍执行查询，保持原过滤条件和稳定排序。`partial` 和 `no_data` 保留原状态，不能据此补零或宣称全量。灰度时仅在实际收到旧 `resource_link` 且没有直返业务结果时，沿原业务及传输 Session 读取，并核 URI、类型、原始摘要及原完整性标记 `complete=true/hasMore=false`；不猜存储地址，也不对旧制品放宽完整性要求。该直返适配对应 2026-10-14 的客户端修复请求和 Native 回包，替代接入说明中对所有交付方式统一必填旧标记的要求。

MCP 查询默认超时300秒，显式 `mcpRequestTimeoutMs` 优先。`mcpMaxResponseBytes` 默认320 MiB，按解码后的 UTF-8 报文字节计量，覆盖结构化对象及转义文本的双份承载；这是客户端接收预算，不是服务端额度或完整100 MiB业务验收保证。读取期间超限即停止，取消仍遵循原身份代际。日志正文仍受独立4 MiB上限保护。

错误先于业务数据解析。保留服务端 `code/category/retryable/suggestedAction/retryAfterMs` 及请求/审计标识；`AI_GATEWAY_MCP_RESULT_TOO_LARGE` 要求缩小查询、减少列或分页，即使返回retryable也不原样重试，不回退 OSS。成员未发布与拒权保留本次失败；握手失败不做负缓存，下一次显式调用重新核权。明确会话过期继续失效原连接并停止当前轮，重新发起问题后按当前身份建立新会话。接入依据为2026-10-14《GEA MCP 查询结果直返：调用方适配说明》，它替代前一天关于固定制品交付的说明；真实环境部署和业务联调另行确认。

`sqlReadLimit` 限定同一 Host 生命周期内对应 Consumer 的物理请求。分页、续期后的再次请求、失败和发出后的取消计数；发出前取消不计数。零额度在登录或委托前拒绝，只开放声明的一个 Consumer，其他 Consumer 直接拒绝；不能换 Consumer 继续使用额度。页数或行数超限拒绝，不截断成完整结果。普通 SQL 失败不累计为后续请求的熔断状态，页面与 RPC 共用该入口。销售只读自动请求另沿 Business 的 `readonlyValidation` 合同计数；历史剩余额度不授权新窗口。

在线销售读取、证据回读和原生 MCP 查询不设模型侧每轮调用次数或重复次数额度。再次显式读取会按当前参数执行在线查询，聚合重新复核当前结果；部署显式配置的物理请求额度仍按上一段执行。身份、Consumer、资源启用与服务端授权仍按原执行合同校验；官方工具遵循当前权限模式。证据索引通过 gea_capabilities 按需读取，系统提示不自动追加索引；证据正文回读仍重新核对当前归属和授权。

## 异步执行与证据归属

[`PromptExecutionState`](../src/host/prompt-execution-state.ts) 私有持有工具输出、失败/拒权事实、回读视图、执行 lease 与证据 store，并在同一个 lease 内保存调用参数快照与准入 grant。[Prompt runtime](../src/host/prompt-runtime.ts) 在实际工具派发前登记执行，派发结束的唯一 post-execute 消费 token；around-dispatch 失败也撤销元数据。hooks 只转交执行句柄、Core 结果与后续 policy 决定；State 的 `finish` 与 `read` 集中结果发布、来源复核和回读投影，runtime 不再配对另一份 grant Map。原 admission 状态继续管理业务工具权限与页面引用。

轮次、实际preset、Agent状态与store身份epoch决定执行是否仍有效。迟到失败、成功和目录事实只记到原执行；新轮或资源切换后的旧结果不能更新当前状态。原始证据写入之后再次核归属，失去归属时不向当前轮发布回执或投影；文件仍保留。回读重新核原 grant/owner/资源，视图去重也只属于当前有效执行，不由同一个Session地址直接授予。

旧磁盘证据在30分钟有效期内仍可按原grant回读：旧MCP记录必须重核确切Consumer、资源工具与资源快照，缺少授权收据就拒绝。当前原生MCP结果不进入此证据发布路径，不产生新的旧式MCP grant。

现有确定性与Host集成检查入口见 [本地检查](local-development.md)。这些实现与fixture不证明当前窗口、真实模型或业务结果已经验收。

## 分析发起与业务提单

| 路径           | 当前实现与条件                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 分析发起       | [Host](../src/host.ts) 的 `submit` 接受已核对 preview 与 workbenchContext，沿 Manage 资源和 Core Session 提交分析。它不调用业务提单接口                                                                                                                             |
| 退回重提       | [Business.salesPlanSubmit](../src/host/business.ts) 使用当前员工的 `X-Access-Token` 和 `X-Tenant-Id` 调用 `/sales-plan/plans/resubmit`。Host 重读来源版本和完整 SKU，只接受数量修改，保留原业务提报人，按原业务键提交新版本。服务端记录实际操作员工，复用提报事务。 |
| 首次提单       | 上述退回重提方法要求来源计划与状态 6–9，不提供独立首次提单流程。业务原型或规格中的首次提单合同不等于本方法已接线                                                                                                                                                    |
| 角色审批与纠偏 | [Business.salesPlanAction](../src/host/business.ts) 复用月初的身份、角色、版本、已有快照和原幂等意图；业务定义见 [角色规则 V1.3](../specs/sales-plan-role-approval-v1.3.md) 与 [纠偏规格](../specs/sales-plan-correction.md)                                        |

M/Z 查询和审批复用原接口。`salesPlanAction` 从新鲜明细核对有效版本及状态，Z 的通过、退回沿月初既有角色与流程校验、原请求正文执行；原响应提供快照时仍核一致性，不要求纠偏专用 context、节点字段或 `ABSOLUTE_NET` 标记。界面保存调整复用 [Business.salesPlanDraft](../src/host/business.ts) 本地草稿，不推进节点；Z 的远端 SAVE 拒绝发送，原月初远端 SAVE 行为保留。0、5、10 和历史版本均拒绝写入；选择查看节点不授予写权限。本轮不执行 DMS。源码规则不证明真实服务或客户端验收通过。

[`SalesPlanTransactions`](../src/host/sales-plan-transactions.ts) 持有本次登录内的重提与审批意图、已验证原正文、在途请求和回执。Business 保留公开写入口与登录权威，只借出当前身份、环境地址、身份取消信号和现有查询能力；退出或切换身份清空事务状态。意图登记时复制调用参数，校验、幂等指纹与发送正文使用同一快照；结果未知时只允许原键原正文重试。审批迟到的401或成功回执不能登出新身份或替换其回执。

桌面重提使用当前员工登录，`resubmitConnected` 只表示已登录，不授予角色或来源数据权限。旧 `serviceAccounts` 引用保留，桌面启动和提报不再读取其环境变量或钥匙串。Host 校验有效来源版本、状态 6–9 和当前修改责任角色；状态 6 仅原提交人可重提。服务端按租户、周期、计划类型和经销商定位原计划，校验功能权限并绑定实际操作员工的幂等回执。接口文档注明目标计划数据范围校验尚未补齐，客户端校验不能替代该服务端约束。响应丢失或损坏后保留原键和原正文重试，身份变化取消旧执行；HTTP 401 仅使对应员工登录过期。系统集成的服务身份接口保留，桌面不回退到服务账号。

## 通知与日志

Workbench 通过本地 `POST /api/gea-proof/api-log/connection` 提交页面连接诊断。Host 校验当前登录范围和字段白名单，按连接 ID 接收累计步骤，忽略乱序到达的旧进度，防止恢复结果被覆盖。范围只用于校验。记录不含身份、会话 ID、请求参数、令牌、业务数据或异常原文，不参与接口重放。

`api-log/snapshot` 中的 `connections` 独立保留最近 100 条连接记录，接口调用记录容量不变。退出、登录失效、切换身份或环境会撤销旧范围。进程退出后记录不保留。诊断上报不阻塞业务，不增加重试额度。若整个连接期间都无法送达 Host，可能没有记录。

桌面消息导航以 Host 的当前身份与 receipt 完成交付。页面确认可见后的 finish 传输失败保留原 receipt 和阶段，重试同一 finish。Host 只在本身份和本次进程生命周期内保留最近完成的 receipt 用于幂等回读；切身份、退出或释放清除它，重复 finish 不清除新 active 任务或重复 ACK。旧壳 pending 404 可以返回不可用，已有 receipt 的 complete 404 保持 finish 失败。

[Business.notifications](../src/host/business.ts) 通过固定通知端点读取列表、详情和未读数。读取不自动标已读或审批；显式 `read`、`dismiss`、`batch-read`、`approval-action` 已有 Host 接线，带当前身份、版本与幂等参数，实际权限与事务仍由服务端核对。忽略先核可忽略事实；通知审批桥与销售计划角色动作是独立接口，不将通知状态当销售审批权。通知来源引用不凭格式解释为 Core Session。

[API 日志](../src/host/api-log.ts) 记录真实 Host 上游请求并脱敏，模型请求／响应正文不保存。重发按实际目录策略、原身份代际、原正文和原幂等键校验；页面由 Workbench 呈现。[批量执行器](../src/host/api-log-batch.ts) 固定样本串行执行，逐条确认写记录，样本丢失或失效时跳过。单次与批量共用[调试互斥](../src/host/debug-run.ts)，不串行化普通业务请求。运行、日志来源及读取绑定 Host 身份代际；停止、离页和身份失效取消所属执行，已发送写请求保留结果未知。进程内保留最近20个结束批次。日志、成功提示和 mock 回执均不证明完整业务结果。

## 未完成验收与追溯

角色契约、纠偏事务及字段部署、正式 DMS、首次提单、真实模型质量、Windows 和 Native 继续依各票对应环境证据核验。受控 fixture、本地构建与历史发布不完成这些验收。[文档索引](index.md) 保留原风险与证据入口。

[0.0.100 原执行说明](history/current-docs-before-20261010/docs/execution-logic.md) 保留旧自动派生、扫描、页面 Consumer 选择、正式发布流程、失败、未验收项和独特实现理由。原命令、端口与支持矩阵仅供追溯。

个人 Agent 的知识与 Cube 查询复用 Manage 保留的可信资源关联。Host 沿该来源解析 Consumer；来源、身份或关联变化取消在途请求，引用不授予业务写入或页面动作。

## 分仓连续问数与补货只读建议

`gea_current_shortage` 的 `locations` 使用所属 Agent 的已安装地点汇总，完整性检查后按当前缺货量降序返回；后续 SKU 查询沿返回的地点编码，不由仓名猜编码。summary、地点排行、SKU分页分别声明覆盖范围。

仅 `branch-inventory` Session 可用 `gea_branch_inventory`。它经 Workbench 的公开 `configured-facts` reader 复用分仓页面的期间、快照、周期、固定SQL和原子分页；summary 是全范围库存与测算，replenishment 只在 SQL 分页前选择正建议量。Host仍决定资源与Consumer，执行前后核安装、启用、身份和取消，不接受SQL或路由参数，不调用Cube或直连回退。用户页面未保存计划/草稿不进入独立问数，建议不是正式提交。结构符合率无已确认规则时保持未定义，不另造比例。

## 大日期库存报告

宿主从 `GEA_AGED_SKILLS_DIR` 读取 Manage 的 business-resources/aged-inventory/skills 正式目录。将 `GEA_AGED_SALES_PYTHON` 配为 Python 可执行文件、`GEA_AGED_SALES_CACHE` 配为本机取证缓存目录，三者均使用绝对路径。四个角色使用当前 Agent 已授权的 bkn-aged-inventory MCP。报告在发起会话的工作区生成。
