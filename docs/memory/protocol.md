# 个人记忆网关合同

可执行响应类型位于 `src/shared/memory-contract.ts`。网关以 POST `/v1/memory/<endpoint>` 接收 JSON，成功返回 `{success:true,result}`，失败返回 `{success:false,errorCode}`。Host 浏览器入口为 POST `/api/gea-proof/memory/<endpoint>`，沿用 `{ok,value/error}`。仅 Host 向固定网关发送 `X-Access-Token` 与 `X-GEA-Environment`。网关按固定环境在线校验 `/sys/user/getUserInfo`；请求体不得含 scope、用户、租户、bank、URI 或任意转发地址。

普通客户端的 Host schema 与部署解析共用公司 HTTPS 默认入口，定义在 `src/shared/memory-gateway.js`。缺省配置仅在读取时补齐，已有 `gea.config.json` 不会被重写。显式自定义 URL 优先，空 URL 保持禁用；私网 HTTP 仍需显式开启。Desktop 将已安装的 `dsh-personal-memory` 沿现有可选插件流程装配，禁用选择继续保存在原 optional state。

| endpoint   | 请求                                                                                   | 响应                                                     |
| ---------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| state      | `{}`                                                                                   | MemoryState                                              |
| list       | `{query?:string,category?:background/preference/habit}`                                | `{scope,state,items,activity?}`                          |
| get        | `{id}`                                                                                 | `{scope,item}`                                           |
| settings   | `{generationEnabled,expectedRevision,operationId}`                                     | MemoryOperation                                          |
| recall     | `{query}`                                                                              | `{scope,memories:MemoryItem[],candidateCount?,partial?,skipped?}` |
| generate   | `{operationId,expectedRevision,bankGeneration,source:{sessionId,messageId,time},text}` | MemoryOperation                                          |
| update     | `{id,category,content,expectedVersion,expectedRevision,bankGeneration,operationId}`    | MemoryOperation                                          |
| delete     | `{id,expectedVersion,expectedRevision,bankGeneration,operationId}`                     | MemoryOperation                                          |
| clear      | `{confirmation:"清空",expectedRevision,bankGeneration,operationId}`                    | MemoryOperation                                          |
| source     | Host 浏览器路由 `{id}`，公司网关无此入口                                               | `{scope,sessionId}`                                      |
| operations | `{operationId}`                                                                        | MemoryOperation                                          |

scope 为 `{environment,tenantId,userId}`。state 为 `{scope,generationEnabled,revision,bankGeneration,count,updatedAt,pendingCleanup?,protocolVersion?}`，其中 pendingCleanup 为 `{operationId,kind:settings/delete/clear}`，初始关闭，revision 与 bankGeneration 初始为 0。item 为 `{id,category,title,content,version,manuallyEdited,source:{sessionId,messageId,time},updatedAt}`。operation 为 `{scope,operationId,status,state?,errorCode?,outcome?}`。status 限 completed/processing/failed/unknown。写操作 ID 为 8–128 位字母、数字、下划线或连字符；同 scope 同 ID 同请求回读同一操作；处理中或未知结果可随后端核查转为最终回执，不同请求返回 MEMORY_OPERATION_CONFLICT。版本不符返回 MEMORY_VERSION_CONFLICT。

## 协议协商与当轮结果

Host 向公司网关发送 `X-GEA-Memory-Protocol: 2`。新版网关只对协商请求输出扩展字段，旧请求保持原结构。`state.protocolVersion === 2` 表示支持新版主题查询；无该字段时插件保持旧补查。Host 严格校验可选字段并剥离未登记字段，旧网关回执仍可解析。`candidateCount` 为非负整数，`partial` 为布尔值；两者不出现时不推算候选总数或完整性。`outcome` 限 created、updated、unchanged、no_candidate、partial、applied_cleanup，区分真实写入结果。`completed` 单独只表示已处理，不能据此声称新增或保存。

Host 另发 `X-GEA-Memory-Recall-Status: 1`。仅同时协商协议 2 和此能力时，网关可在整轮明确无需召回的空结果中给出 `skipped: true`。该字段严格接受可选布尔值。未查、查空和故障保持各自含义，不能以查空或异常冒充跳过；组合请求只跳过部分子问时也不报告整轮跳过。明确排除个人记忆的请求在读取条目前结束。通用解释、创作、纯翻译及行业一般做法按子问跳过，个人事实翻译、按本人偏好生成和其他个人子问继续召回。

明确本人姓名、岗位、团队或工作地点的问题仅按对应标题或稳定主题元数据读取当前背景条目，不扩展成整个背景分类。插件为相关短追问提供的 `当前会话最近明确的用户主题：…\n当前追问：…` 作为同一查询处理，目录路由沿最近明确主题；没有此上下文时网关不猜测省略的主题。

全局禁查和整轮跳过时只核身份。局部禁查沿用本人身份目录约束，仅定向读取当前版本中能确认单一主题且符合许可范围的自动条目，不做宽泛检索、补查或复核。单主题证明随自动写入确认一同提交，或在其他获准读取后按当前版本更新。SQLite 的 documents.topic_proof 只保存归属摘要、证明类型及必要的偏好对象边界、互斥版本引用及事件字段类型和摘要，不保存正文。摘要绑定 bank、逻辑条目、物理文档、版本、分类、标题和主题键。重启后只采用绑定仍然匹配的证明。手编、删除、换代和版本替换使旧证明失效。旧库升级只增加可空列，未确认、损坏或超出边界的证明保持受限。禁止为补证明额外读取正文。

禁查和整轮跳过的召回不触发外部回执恢复或清理，待办仍保留。下一次同身份允许恢复的请求继续核查。普通召回自身份校验起共用截止时间，包含恢复、清理、读取和复核。只返回截止前已核验且仍有效的事实。逐问缺口原因只用于无正文诊断，HTTP 仍沿用 `partial`。

语义分差和单条候选的分类不足以确认事实。网关保留有直接依据的结果，只对仍缺证据的普通子问按需复核。服务端配置 `MEMORY_RECALL_REVIEW_API_KEY` 后，仅对身份校验通过的 production 请求启用 [Hindsight 决策模型](https://docs.hindsight.ai/inference/decision/) `hs-decide-1-flash`。该设置允许将待核子问、候选标题和正文发送到 `https://inference.hindsight.ai/v1/systemone`，可能产生推理费用。默认关闭，不沿用存储或提取密钥。移除该变量并重启网关可关闭复核。

复核每轮最多一次、合计最多六个候选。拆出的单项要求有多个候选时，网关在同一次决策请求中按子问提供独立选项，每问选取组内的一条证据或拒绝全部选项。同时询问去哪里和做什么时，满足拆分条件的两个属性在同一请求中共用候选。两项可选择同一记录，缺一项时保留可证实的部分。多对象子问逐条判断一份记录能否证明其中一个对象的属性，网关核实数量。同一请求可包含两种子问，跨组选择无效。同一正文被多个子问引用时只发送一份，各组仍使用各自的临时编号。敏感候选在分配名额前排除，原问题含敏感信息时不发起外部复核。局部禁查沿用受限路径。模型只按临时编号选择候选，不能生成事实。缺失、额外编号或格式错误使整次复核失效。复核不可用时仍交付已确认事实并标记部分命中，没有可交付事实时报告服务不可用。复核未启用、明确拒绝和复核失败在诊断中分别记为 `review_disabled`、`review_rejected` 和 `review_unavailable`，不写入正文。

合并时先核对本人身份和具体项目归属，优先为未覆盖的子问保留证据，再按原顺序补充去重后的记录。一份已交付的本人岗位、单位或团队记录直接写明姓名时，可同时支持姓名查询。网关按原问题和实际交付的当前版本重新核对覆盖状态。计数问题按对象去重并核验各自的属性和量值单位。同组有部分支持的证据时，其他候选的支持票不能自动抵消缺口。计数属性尚未识别或原句有未处理的明确要求时，不把现有候选数量当作完整性证明。已交付部分事实时报告 `partial`。未交付时仍区分查空、跳过、受限和不可用。客户端的命中状态不保证最终回答正确。

Host-only `geaMemory.reportActivity(identity, event)` 同步接收本机状态，不发送网关请求。`identity` 使用本轮开始时捕获的 `geaMemory.identitySignal()` 原对象，`event.id` 使用本轮随机 UUID，仅用于内存合并。先报告 recall，再以相同 ID 更新 generation。recall 为 `{status,injectedCount,candidateCount?}`，status 限 matched、empty、skipped、unavailable、partial；injectedCount 为实际提供给模型的 0 至 5 条，candidateCount 若可确定则不小于 injectedCount。generation 限 disabled、skipped、processing、created、updated、unchanged、no_candidate、partial、applied_cleanup、completed、failed、unknown、invalidated。多操作聚合出现失败时由插件报告失败或部分完成，不把部分成功报告为整体成功。

`geaMemory.list` 与浏览器 `memory/list` 返回可选顶层 `activity`，不放入 state。只保留当前身份最近 10 轮，按首次接收时间新在前，每项为 `{at,recall?,generation?}`，at 为 Host 生成的 ISO 时间。更新保留该轮位置和首次时间，不暴露内部 ID、会话编号、正文或任意附加字段；调用方修改返回对象不影响 Host 内存。身份变化立即清空，旧身份和非法报告静默丢弃，已移出最近 10 轮的生成回执不能重建一轮。列表先向网关确认当前身份，失败或身份变更时不返回缓存状态。浏览器只读取列表，无上报或自动生成入口；旧 Host 无 reportActivity 或列表无 activity 时保持旧行为。此状态仅证明已提供给模型的数量，不证明模型采纳。

`gateway/personal_memory.py` 的 Metadata 是持久化元数据 owner，SQLite FULL synchronous。`transaction()` 使用一个 RLock 与 BEGIN IMMEDIATE；短事务只读取或写入元数据，不在全局 DB 锁内等待 HTTP/模型。列表先取元数据快照，释放事务后在总时限内读取正文，返回前重核 revision/generation。自动任务捕获 scope 的 revision 和 generation；按 scope 串行锁只登记候选及重核 enabled/revision/generation 后切换当前版本。候选的远端 retain/轮询不占控制操作的锁，SQLite transaction 仅包短元数据操作。手工编辑、删除、清空沿该 scope 锁串行，提高 revision；清空先提高 generation，旧任务不再进入当前 bank。Hindsight 是正文唯一存储，documents 表登记稳定条目 ID 与当前物理 document 指针、分类、标题、版本、人工编辑、来源、时间与删除标识。`bank_id(scope,generation)` 是唯一映射。列表仅回读当前代次未删除的登记 document，不能从后端枚举重建已删除条目。

每个 SQLite 文件只由一个网关 ThreadingHTTPServer 持有。POSIX server 启动先取得规范化元数据路径旁的独占文件锁，进程退出由内核释放；其他 server 不能接管仍存活的 owner。新 owner 将前任留下的 processing 自动任务标为 failed，有候选时在同一事务登记清理，无候选的模型阶段也结束为 failed。它不重放原始输入或采用中断任务的迟到候选。人工 processing 回到 unknown，随后按原后端操作核查。所有权不依赖 PID，容器重启复用 PID 不会认领旧任务仍在运行。

generate 和 recall 只暴露为 Host-only geaMemory 方法；浏览器不能提交原始输入建立自动生成任务。GEA 确证登录失效才返回 MEMORY_UNAUTHENTICATED；Hindsight401是 MEMORY_BACKEND_UNAVAILABLE，不得退出 GEA。所有成功回执带已验证 scope。

自动生成只处理 pre-step 已按 enabled/revision/bankGeneration 准入的当前新增原始 user 输入，在对应 turn/end 后后台调用。session/event 的 user/message 为已准入消息补真实来源时间，不能凭事件重新准入旧消息。插件正常装载即注册 hooks，没有额外 enabled 总开关。关闭生成不影响召回；不能以 turn/end 时临时读取的 enabled 回扫历史。

新写入按可独立更正的事实组织。提取时要求分开不同对象与属性，完整保留主体、时间、条件、例外和否定。对与原证据一致、可逐项核验的并列身份、任职履历、偏好和习惯，网关再按字段或对象拆分。共用条件的偏好在每条保留该条件。独立条目的键由分类与稳定主题派生，值和排列顺序不参与。拆分后的候选整体保留五条上限，冲突、证据不明确或超限时保留原候选，仍经原手编保护与单主题判定。已有混合记录不自动改写。

同一固定会议、外录路线、混音版本、写作场景或项目分工的多项细节可能共用主体、时间和限制。整段通过过滤后，网关核对原文中的对象、候选分类和标题。模型给出描述性标题时，可从原文还原双方都明确提及的对象。单项候选须逐字提供完整原文证据。正文逐字一致，或只改写了偏好引导语、具名混音版本的语序、列举时的连接词“并”，才可采用原文。对象、数量、否定和其他细节必须保持一致。拆成多项的同类候选须共同引用整段，或逐句覆盖全部原句。引用分句允许略去句末句号或分号。各分句能归属同一事件且主题键无冲突时，使用原文整体作为正文和证据。任职信息分开处理，模型将单位和部门写入同一项时，只有每个字段的值和对应原文都有依据才按字段还原。未匹配结构的候选仍按单句证据校验。不拆散职责与否定，不因首次读取旧文档补发事件证明。手编保护和五条上限不变。

普通召回未启用外部复核或复核失败时，截止前可在已经读取并通过基础过滤的候选中核对多对象问题。复核明确拒选时保留该决定。核对当前用户、代次、版本、正文摘要、对象数量与指向。按明确主体补充各场会议、路线或版本的证据，相关身份字段只按当前追问提取。岗位和所属单位需要关联时，补充的单位必须与岗位同源。不同来源、缺失对象或同名歧义不能相互替代。补充证据不触发新的文档读取，也不单凭数量解除部分命中提示。

受限召回先在目录中核对当前版本、明确排除的对象、获准对象和数量。事件证明仅增记事件类型、属性名称、绑定正文的摘要和可选的项目代号摘要。对象或代号有歧义、禁查范围不清时不凭事件证明读取。读后复核正文摘要，按交付的每个对象分别核对所问属性。某一对象缺少时长等信息时，其他对象不能代为补足。其他未确认条目造成的范围疑义继续标记部分命中。

服务端提取模型配置仅从 MEMORY_MODEL_URL、MEMORY_MODEL_KEY、MEMORY_MODEL_NAME 读取，不下发客户端。提取只产出 background/preference/habit 的最多五个短条目，要求原文证据；引用、假设、凭据和不稳定任务排除。无候选不写 document。topic_key 是稳定主题元数据，用于更新未手编条目。手编条目作为只读约束，再做独立保护判断，只有明确与全部手编事实无矛盾的候选允许保存；新 ID 不能绕过，同类无关新事实仍可保存。unknown/processing 的手编请求阻止新自动准入。

只有模型连接建立时的 URLError(ConnectionRefusedError) 会在当前模型调用内重试，最多尝试三次，重连前分别等待 250、500 毫秒，每次沿用原请求超时。HTTP 响应失败、已接收请求后断连、身份及 Hindsight 请求都不进入该重试；整个生成操作和已提交写入不重放。持续被拒绝时保留原失败回执，未来新回合可重新准入。生成失败的服务端日志仅记录操作编号、阶段、错误类型、HTTP 状态、耗时与是否提交，不记录正文、身份或凭据。

每个自动 operation 保存请求 SHA256，禁止保存原始输入和记忆正文。pending_retains 在后端提交前持久化 document、bank代次、稳定后端 UUID 与条目元数据；正文仅在 Hindsight。异步 ACK 后查询 operation completed 才登记可召回条目。明确失败返回 failed，提交后状态不明返回 unknown，重复请求和重启回读不重发 retain。关闭生成会隔离未确认候选，保留此前确认的当前版本；清理完成才确认关闭。API 日志仅保留调用审计元数据，禁止保存输入、记忆或编辑正文与重放请求。
update 在 scope 锁内比对条目 version、scope revision 与 bankGeneration，先提高 revision，再以稳定后端 operation ID 写入独立候选物理 document。pending_edits 只保存候选与原当前物理 ID、分类、标题、版本、来源、时间、控制版本和后端操作 ID，operations.request 保存请求指纹，不保存编辑正文。后端回执未知或 not_found 保持 unknown；operations 只核查，不重发 retain。显式 update 重试必须匹配原请求指纹，重新核当前版本、物理指针、代次、清理归属及原操作未终止，才以原后端 UUID 和原物理候选幂等重发客户端提供的正文。processing 只查询；完成、失败、被控制操作放弃或已进入清理的请求不能重发。提交在途登记阻止清理提前删除该后端操作，关闭、删除、清空先把候选标为放弃，再等待既有 IO 结束。只有 completed 且控制版本仍有效时才切换当前指针、增加条目版本并设置人工编辑标记；旧物理版本在同一事务进入持久清理。失败或被放弃的候选保留原当前版本的内容、版本、来源和人工标记。未知编辑期间仍可读取和召回已确认的原当前版本，新自动生成和其他人工编辑保持阻断。失败和冲突保留 UI 草稿，清理后可用新操作 ID 重试。

会话归属只由 Host 的 MemorySessionLedger 保存在 profileContext.dir/personal-memory-sessions.json，以 dsh-atomic-write 的 withFileLock 串行写入并原子替换。缺失表示尚未绑定，损坏或读写失败拒绝授权。geaMemory.bindSession(sessionId,signal) 仅供 Host 插件在 recall/capture 路径调用，先在线确认当前 scope，再检查已有绑定、inspect 会话存在并落盘。没有浏览器绑定入口。来源按钮只提交当前条目 ID，Host 取当前身份的条目、核 ledger、通过 sessionController.inspect 验证会话与原 user/message 存在，然后返回 sessionId；client 仅调用 Core uiWorkspace.openSession 并关闭设置。未知绑定、其他账号绑定、缺失会话或消息均不返回来源内容。所有模型 provider 和 compaction 入口沿同一 ledger 核对归属，恢复和 fork 继承限制。缺少可信绑定的记忆历史拒绝认领；切账号中止旧模型等待，即使 provider 忽略 abort，也不发布迟到结果。

删除、清空与关闭的清理回执

自动更新先写独立候选 document，确认成功且控制版本仍有效时，才切换当前条目的物理指针。条目 ID 保持稳定。提交响应丢失或后端结果未知时保留 unknown，旧版本仍参与列表与召回。查询只按原后端 UUID 查回，不重发 retain；后端处理中继续等待，completed 后重新核对当前权限、控制版本和条目版本再采用。采用与完成回执在同一事务提交，并发回查保持同一成功结果。已登记候选的进程中断沿同一路径恢复；缺少恢复元数据的旧候选不能采用，按失败清理。多候选批次若仍有未提交条目，恢复回执为 partial，不重建其正文。明确失败或被关闭、编辑、删除、清空撤销的候选才登记持久 cleanups。迟到完成的被放弃候选不能再采用，清理后原操作仍报告 failed；同一批次已经采用的版本保持有效。查询及新生成/编辑准入继续处理已有清理，切换后的旧物理版本也沿 cleanups 清理；同一操作已有旧版本清理时，仍独立查回未知候选，不能把它一并放弃。pending_retains 只保存逻辑条目、候选物理 ID、后端 UUID、控制版本和条目元数据，不保存正文。

单删先持久化条目 tombstone，提高 revision 并退出召回。清空先提高 revision 与 bankGeneration，所有分类立即进入新空代次。两者保持生成开关值及聊天记录。已提交的候选与未知人工编辑也加入清理目标。未确认的人工编辑继续从原当前物理指针返回匹配的正文和元数据。

cleanups 逐步持久化后端终态、物理删除及待删除的父/子 operation ID。正在处理的后端任务等待自然 completed/failed；cancelled 不能证明正在执行的 IO 已停止，因此保留 unknown。文档或 bank 删除前后都检查该 bank 的归纳/图维护任务，完成后再清除含原文的 terminal 父/子 operations。删除完成后清除本地旧行的 title/source/topic_key，只保留 tombstone 所需信息。失败或未知保留任务，重启后的 state/list/get、允许恢复的 recall 和对应 operations 会继续核查。新控制操作串行，未知控制操作期间不能切回旧 bank 或重新提交自动生成；查询和同 ID 重试复用同一任务。

控制操作接管候选时，在同一事务把原生成或编辑标为放弃，按代次、物理 ID 和后端 UUID 合并清理目标并继承已确认进度；迟到原请求不能另建第二个清理所有者。清理任务移除和 completed/failed 回执在同一事务提交。旧重复任务的恢复只能使用同一 scope 已持久完成的整 bank 清空凭证，核完整 clear 顺序、回执代次和该代次没有 pending 写入。当前代次已经前进、其他 scope 的回执或后端 not_found 本身都不能证明清理完成。

部署前必须关闭该 Hindsight 实例的原始 LLM trace，并处理本票已知合成数据的旧 trace。已安装版本的 document/bank/operation 删除不会移除 PostgreSQL llm_requests；仅关闭新 trace 也不会删除旧记录。该前提及实证入口由根规格与 research/deletion-retention.md 维护，服务器验收票确认后才能声明存活记忆副本已清理。备份/WAL 的即时擦除不在声明范围；恢复备份时须同时恢复删除元数据并重放 tombstone/废弃代次清理，完成前保持隔离。

## 个人记忆回归入口

| 场景 | 执行位置 | 回归检查 |
|---|---|---|
| 输入包含凭据标签、裸推理密钥或 SSH 登录命令 | 插件在准入前跳过记忆处理，网关在拆题与提取前独立检查 | 插件仓 `tests/pre-step.test.mjs` 和 [网关入口测试](../../gateway/tests/test_recall_selection.py) |
| 同一实例接收不同环境的请求 | `Gateway.recall` 按已认证环境选择复核器 | [生产与测试身份交替请求](../../gateway/tests/test_recall_selection.py) |
| 复核服务失败、明确拒选或无可用证据 | `Gateway.recall` 与 `linked_question_evidence` 核验证据并保留部分命中状态 | [多事件召回](../../gateway/tests/test_event_scope.py) 和 [复核失败](../../gateway/tests/test_recall_reviewgate.py) |

## 首次引导和本人设置

协议 2 通过 Host 的同名 POST 入口使用以下两项能力。未提供这些能力的网关不触发首次引导。页面不提供身份，网关仍在线核定当前环境、租户与用户。

| 动作 | 请求 | 返回 |
| --- | --- | --- |
| profile | 空对象 | scope、state、binding、version、status、values 和可选 pendingId |
| profile-save | mode、values、binding、expectedVersion、expectedRevision、bankGeneration、operationId | MemoryOperation |

binding 从读回取得，仅防止意外把另一身份的草稿提交到当前账户，不充当认证。状态 new 首次展示，later 留下继续入口，skipped 不主动弹出，done 已处理。已有对话记忆的老用户可从设置进入。保存时 mode 为 saved，values 至少有一个非空数组。业务范围字段为 region、province、base、branch、category、metrics、workNotes，表达字段为 style、format、styleNotes，习惯字段为 order、steps、habitNotes。详略和分析顺序各单选，说明每条最多 200 字。普通标签为用户确认的显示名称，仅作偏好，不作为授权、正式组织代码或页面查询参数。later、skipped、clear 均只接受空 values。clear 仅清除本人设置，原清空所有记忆仍覆盖两类数据。

本人设置使用保留逻辑文档 gea_manual_profile 和独立物理版本，来源为 manual，无对应会话。该文档不进入对话条目计数、普通列表、直接编辑、来源跳转或自动提取。正文只存 Hindsight。首次写入及修改复用人工编辑的操作回执、版本校验和清理屏障，完成后才能读取新版本。客户端回读版本与内容后才报告成功。开关仍只控制自动生成。

同时声明协议 2 与 X-GEA-Memory-Profile 为 1 时，允许召回的相关请求可附加 manual 对象，含 content 与 updatedAt。禁止查询、局部排除、敏感输入及跳过的请求不附加。插件将本人设置放在普通召回之前，沿用会话绑定、当轮版本复查和总预算。普通业务问数仅可附加预设的回答详略、呈现方式和分析顺序。业务范围、指标、常用步骤和所有自由文本均不作为普通问数的默认条件。仅当用户单独询问本人已保存的某一类偏好时，才按类别展示原值。复合问法不触发该展示。本人设置不参与工具选择、MCP 参数拼装或页面筛选。业务工具与数据页面仍须单独取得权限并校验条件。日志只保留审计元数据，禁止重放。
