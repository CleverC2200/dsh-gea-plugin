# 测试计划、并发与历史权重

自动 `source-quality` 联合检查的当前分片与覆盖迁移见[测试覆盖对应](test-coverage-migration.md)。以下 `plannedShardCount` 描述手动 quality 入口；本票不以固定完成时长作为验收门槛。

手动运行 `source-quality` workflow 时，`comparison_base` 必须填写本票已登记且当前 ref 可达的完整祖先 SHA。它按该基线到当前候选的差异选择受影响检查，具体基线沿用本票输入；不能将手动运行等同于自动全覆盖。

手动验收的 `sdk_cache` 默认为 `reuse`，实际冷热状态以 SDK 准备回执为准。显式选 `cold` 只跳过 SDK 成品缓存的恢复与保存，保留包下载缓存、原准备流程及源码和产物校验，不删除已有共享缓存。冷热耗时对照使用同一候选和 `comparison_base`，并核对完整文件集合与逐例结果。

`source-quality` worker 在固定 Core 检出和当前源码校验后、依赖策略恢复及 SDK 准备前运行 `source-preparation.mjs`。联合检查会在 checks 阶段运行独立的 final-group 合同，即使该文件不在逐文件测试集合中；前置检查按该执行路径及显式所选消费者核历史 Core 提交、树与准备元数据，不获取新输入、不切换 HEAD。历史准入案例与前置检查共用 `finalGroupHistoricalCore`；只读取当前提交的策略生产者不承担历史输入要求。

并行分片在等待构建前安装锁定依赖并准备适用的浏览器。恢复执行时重新绑定候选、分片和计划，校验浏览器文件和共享构建凭证，再执行原有检查与测试。构建端和分片端分别在各自的准备阶段装配上游依赖一次。准备完成只允许进入构建阶段。

最终门禁保留原严格分片聚合，并将结果保存为 `source-check-execution.json`。现有 `source-budget-<attempt>` 产物同时保存该结果及扩展的 `source-budget.json`，GitHub Summary 展示登记池、选择集合、平台暂缓项、已验证文件与用例数量，以及 job 耗时。JSON 保留未直接选中的入口、owner 对应、逐 worker 阶段及慢文件。轻量检查只记录公开入口完成，缺少严格逐例回执时用例数为未知；缺失、异轮或失败回执不能成为已验证覆盖。

门禁内报告的时间截至观察时刻，不含后续上传与清理；完整耗时需在工作流结束后使用既有 `quality-hosted-budget.mjs --source-report FILE --mode completed` 读取同一 run/attempt。附加 `--source-checks DIRECTORY` 可从已下载的同轮 worker 产物重建覆盖汇总。历史600秒参考只作信息展示，不改变功能准入。并行 job 时间相互重叠，不能相加作为工作流耗时。

`quality-test-execution.mjs` 为 required/affected 完整集合生成计划并核验逐文件执行回执。分片数沿用 `plannedShardCount`：无 Profile 使用一片，其余按历史成本和未知文件保守权重计算，上限十四片，实际非空片数来自冻结计划。文件并发数不改变这个公式，也不减少选择集合。 Node 参考墙钟按220秒规划，两槽保守计费不随实际文件并发数变化。该参考来自旧完整 hosted 样本的350秒启动及准备预留、30秒收尾预留，从600秒目标中扣除；主线的单分片 producer 路径继续按原规则执行。固定预留不是本轮观测，也不保证额外分片必然更快，最终仍须核完整 hosted 实测。

分配保持原先未知优先、已知耗时降序及空片先填。Profile 文件只分配给尚未达到均摊上限的片，上限由当前平台的 Profile 文件总数与实际分片数确定，避免历史权重将多个 Profile 集中到少数片。此后对每个候选片，将待加入文件按片内传入顺序排入固定数量的槽。有历史权重且每片 Profile 文件上限至少为三的三并发计划，优先分给累计权重最低的片，避免把多个长文件集中到已有空槽的同一片。同分时按三槽预计完成时间和累计权重一半中的较大值比较，再按片 ID 决定。较小的三并发 Profile 集合直接从第二项开始比较，其他计划按槽位预计完成时间和片 ID 分配。执行并发和对外预计时间仍按真实槽位计算。执行入口通过 `node:test` 的 `run({ files })` 按冻结片内顺序派发，使用独立进程隔离。直接调用 Node CLI 的 `--test` 会先按文件名排序，不能用该入口的顺序解释当前执行回执。未知文件只使用保守排序权重；包含未知文件的预计耗时仍为 `null`。

公共 CLI 接受 `--test-file-concurrency 2|3|4`，默认二；Mac 和普通调用保持默认。显式三或四并发的调用在 plan、prepare、build、checks、tests、summary 及回执校验阶段传相同参数。后续阶段重算的计划必须与 `--execution-plan FILE` 完全一致；省略显式并发参数或改为其他并发数会拒绝。Node 实际使用冻结计划中的 `--test-concurrency`。

`verifyExecutionPlan(plan)` 公开原有计划哈希、完整覆盖、片标识和非空检查，并校验并发只能为数值二、三或四。`verifyExecutionCapacity({concurrency})` 在三或四并发时读取当前机器的 `os.availableParallelism()` 和 `os.totalmem()`，要求至少四个可用 CPU、12884901888 字节内存，未知或不足以 `QUALITY_TEST_CAPACITY_REQUIRED` 拒绝；不自动降级。二并发不增加容量下限。可选 `resources` 是小测试的系统边界入口，真实 worker 省略它。执行入口在启动 Node 前重新检查，真实容量观测写入执行回执，动态观测不进入确定性计划。

三并发计划通过本次真实容量校验后，`runExecutionPlan` 在每个非空片的子 Node 启动环境中设置 `UV_THREADPOOL_SIZE`。`active=min(3,片文件数)` 只记录分片文件数量，池预算按配置的三槽计算为 `min(4,max(1,floor(可用CPU/3)))`；四CPU时各分片均为1，稀疏分片保持相同预算，覆盖继承环境、调用方 environment 和 env-file 的同名值。二/四并发保留原环境协议。每片 result 同时保留本次 `capacity` 及 `libuvPool` 的 `declared` 大小、activeFiles、CPU及来源，汇总只保留 results 时仍可按各片实际容量独立重算，不能借一片容量解释其他片；这是启动声明，不是 native pool 实际线程观测或进程树CPU硬限制。该值也会被默认继承环境的测试文件及Host/launcher后代继承；启动后不动态改变，片尾只剩一文件时不会扩池。C3am 本机小语料不能证明两文件档、真实Linux/Profile或600秒收益，单片与全轮仍须 fresh hosted 实测。

当前 `quality-test-timings.json` 的来源、提交、环境和文件集合以表内 `source`、`inputs` 和 `files` 为准。更新来自同一完整通过运行的回执；原始 CLI 导出保留，提交的长期参考表沿用 `historical-reference-only`、`not-acceptance` 约定。来源标签不改变测量值或使参考成为验收证据，不混轮回填。此前 [run 39095827120](https://github.com/CleverC2200/dsh-gea-plugin/actions/runs/39095827120) 的 176 文件样本及未达旧性能目标的结果仍保留在历史提交和原 artifact，不再指代当前表。

本次参考取自 [run 50503670607](https://github.com/CleverC2200/dsh-gea-plugin/actions/runs/50503670607) 的同轮 27 个分片完整回执，保留该轮源码摘要。刷新参考不代表当前候选已完成 hosted 验收；当前输入变化后仍按下述规则撤销可信预测。

[`quality-test-timings.mjs`](../scripts/quality-test-timings.mjs) 在准备前按实际 checkout 过滤样本。schema 2 将测试文件摘要与全局 `inputs` 摘要共同用于可信预测；全局输入任一改变或缺失，全部可信预测失效。Node、平台、Core、文件并发变化也会撤销预测和历史排序提示。没有字节绑定的旧格式视为未知。失效原因进入计划来源，可信预计耗时继续为 `null`。

每条记录可显式声明 `fixtures` 依赖。当前历史表和回执导出的逐文件 `fixtures` 均为空数组，不能据此声称测试没有共享依赖，或已经具备细粒度依赖保证。全局输入漂移后，测试正文和已声明 fixture 未变的记录仍可作为 `orderingFiles`，仅提示跨 job 分片安排，不成为当前耗时预测。测试正文、显式 fixture 改变或删除时撤销该提示；新文件不继承旧文件时长。刷新时须从同一冻结 run 的完整回执取样，并从该 run 的源码 HEAD 取摘要。

多场景文件当前按[测试覆盖对应](test-coverage-migration.md)拆为独立入口，保持原case的私有Profile和Host。联合检查按每三个 Profile 文件分一片，到 23 片后按每六个 Profile 文件一片的需求继续扩容。其他文件每四十个分一片，取两者较大值，上限 40；小集合继续按实际文件数收缩，不将账号额度视为已保证的runner位置。三并发时，若剩余分片能容纳其余所有 Profile 文件且原单片上限不变，四次启动的 `source-update-web.test.mjs` 独占第一片。容量不足时沿用普通分配。

共享构建和依赖策略作业在选测完成后同时启动。构建端先检出固定源码、复核选测与 Core 历史，然后必须取得同一仓库、运行与提交的成功策略回执，按真实生产轮次、产物编号及摘要恢复策略，才能安装或构建。分片仍依赖成功的策略作业，并在执行前等待已完成的共享构建。两处等待在前十次间隔使用 2.5 至 3.5 秒的随机延迟，之后逐步延长。失败、取消、回执缺失、重复或不匹配都会阻断。

联合源码检查在依赖策略作业中并行执行仓库语法、资源与差异检查。通过前后都要核对源码，分片按运行编号、基线、提交、源文件摘要、平台与 Node 版本复核。缺失结果仍执行本地检查，摘要不符则停止。构建作业通过三仓输入合同及五项源码检查后，才将回执和产物放入同一份摘要保护的清单。每片核对原构建作业、候选输入、选择计划和本地源码，再运行本片官方 TypeScript 检查及行为测试。没有共享回执的普通路径保留完整检查。

矩阵内每个作业单独准备 Core、上游和依赖。SDK、上游准备与分片的 Ubuntu 软件源索引更新并行，全部成功才继续。含 Web 的 SDK 缓存使用独立键，首次可从原 SDK 键恢复，再依照原有校验补齐 Web。矩阵只允许第一片保存 SDK 缓存，冷启动仍不读写 SDK 缓存。Linux 安装在一次磁盘准入内为两路各预留 3 GiB。Workbench 与内嵌库存项目按先后顺序安装，Manage 和 GEA 使用另一条串行路径。任一路失败时停止并回收同批安装进程。浏览器、运行目录和 Profile 不跨作业复用。

同仓采用本版 source-quality 的矩阵共享 32 个并发组，留出容量给构建、门禁及其他作业。单批 23 片使用不同组，按工作流运行序号轮换起点，连续批次的长测试优先落在不同组。同组后续作业使用 [GitHub 并发队列](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) 等待，不抢占已运行的分片。每组最多等待 100 个作业。单片检查单独分组，原 PR 级取消策略不变。旧工作流、其他仓和其他工作流没有参加这套调度，账号可用容量仍会波动。分片编号、计划摘要、完整回执和最终门禁独立于调度组。

固定版本的 actionlint 尚不识别 queue 字段。预检只对 source-quality 的 source-checks 下完整匹配的非取消队列做兼容校验，仅在原生错误精确指向该行时重验其余配置，保留原始结果与其他错误。既有 serial-merge 兼容规则单独生效。

更新时在锁内核对选中版本与候选的清单和组件。只有外部根目录和锁文件集合相同的记录共享本次读取，每份记录单独比对。锁前准备、装配输出、激活前验证及写入后回读各自扫描，不跨锁、激活、重启或用例缓存结果。

此前一次历史拆分将当时 `returned-resubmit-web.test.mjs` 的 11 个用例分成三个测试文件。当前 17 项场景的七文件对应见[测试覆盖对应](test-coverage-migration.md)。它们共用 [`returned-review.mjs`](../tests/fixtures/returned-review.mjs) 的纯 fixture，每个 case 仍有独立状态、私有 runtime、完整源码组合校验与 window admission；测试函数体和业务断言保留。不能把原单文件 330486.690586ms 当成新文件已测耗时，新文件先记未知。Source 90000ms、Host 45000ms、容量下限与业务动作预算保持。

上述历史 11 个 case 的生命周期证据中，准备与到可操作窗口累计占 83.6%，不是固定 25 秒清理等待。跨 case 复用基础层必须先证明它只读、绑定同组源码与完整外部依赖字节，并在每个 case 单独派生配置、budget、selection 与授权。现有组合包含私有路径，不能直接当成可重放授权缓存；本轮保留完整逐 case 检查，实际墙钟收益由新冻结输入同范围 hosted 运行验证。

Profile 夹具将固定来源文件交给原准备入口，只在准备需要时读取记录，完整来源与产物校验仍由 `prepareSourcePlugins` 执行。需要直接消费构建资产的调用方继续使用完整解析入口；已有 selection 与 coreOnly 不读取未使用的来源文件。准备前取消保留原取消原因并清理私有临时目录，不先触碰尚未使用的输入。

当前手动完整源码集合使用 `test:full`，直接枚举顶层 test、contract 和 browser 文件，保留严格 reporter。它不再解析另一条 package script 来计算余集，也不作为 GitHub 定时全量任务。工程脚本、桌面 unit 和安装验收继续各自的受影响或人工入口。
