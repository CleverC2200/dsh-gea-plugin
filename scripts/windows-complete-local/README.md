# 官方布局 Windows 公司包

`Delivery fixture checks` 的 `workflow_dispatch` 接受 `windows_complete_input` JSON。0.2 完整包的 Core 由 `scripts/ci-core-policy.json` 的 required 项统一选择，采用当前 workflow GEA HEAD、已发布三包和固定来源的 `@cleverc2200/dsh-personal-memory` 归档。个人记忆是桌面必需输入，不改变公司三包更新组合。GEA `package:desktop:win` 是旧壳入口，不产生此完整客户端。

Windows 0.4 用登记的 0.4.0-rc.1 Core，五份归档和插件来源均在 `plugin-release/0.4/` 下。正式输入的 `predecessorRun` 指定同仓已有 Actions 运行编号。该运行应有 `windows-04-predecessors` 工件。安装器从固定的 0.4 OSS 地址下载插件原件，按输入摘要验收。该作业不发布安装包或更新频道。前版工件根目录含以下文件。

- `core.bundle` 保存登记的完整 0.4 Core 提交，`native/` 保留同版 Windows 原生文件的相对目录，按仓内 `windows-04-native.json` 装配。0.2 和缓存任务仍使用原仓库检出。
- `predecessors.json` 为四项数组。前两项按 .948、.951 排列，`receipt`、`core` 和 `archive` 分别指向对应版本原始回执、Core 清单与 GEA 归档。后两项分别指向 20261222.2 和 20261224.1 的原始 `installer` 和 `resources` 目录。相对路径以清单所在目录为准。每版保留 app.asar、scripts 中的 Core 清单、策略及 company-seed 清单和原归档。
- `client-input/receipt.json` 使用已核准原件，同目录按回执相对路径保留 `packages/client/ui-conversation`、`packages/client/ui-workspace` 的来源与编译产物。构建在独立副本上装配，使用官方入口重新登记并核对运行时，之后才执行原签名步骤。

本机非冻结构建用 `GEA_DESKTOP_CORE_PREDECESSORS` 指定同一份 predecessors.json。`gea-local/core-predecessors.json` 只证明前版材料核对通过。真实迁移仍需安装验收。未签候选的 `frozenRuntime` 只能用于本机。

先用公开输入检查，不执行构建：

```sh
node scripts/windows-complete-local/input.mjs --input /absolute/final-desktop-input.json --source-sha <actual-workflow-head>
```

输入沿 `released-input.fixture.json` 的结构填写真实最终版本、GEA SHA、三包不可变 OSS URL 与 SHA、Core proof 和原更新来源。该夹具保留2026-10-18真实归档身份与当时 App 的 Core proof，现在用于旧输入拒绝回归，不是可复制的当前发行输入。`DESKTOP_CORE_POLICY_MISMATCH` 要求重新生成当前 Core 的输入与产物证明，不能只改 head。最终三包必须先通过普通交付和公开 `release:preflight`，保留原交付与源码覆盖证明。桌面版本仍由发行负责人核全部已用版本后分配。

Mac 输入检查增加 `--mac-baseline`，与实际构建使用同一底包校验。底包是不可变的完整 App，不能通过更新插件或改写 metadata 升级 Core。`DESKTOP_MAC_BASELINE_CORE_MISMATCH` 要求先从 required Core 重建完整底包，再更新 `scripts/mac-complete-local/baseline.mjs` 的来源和摘要。当前登记的历史底包会被拒绝；此修复未生成新底包或替换已安装客户端。

Windows job 实读两仓HEAD及clean、下载三TGZ并核SHA及manifest，再运行官方构建、seed准备、NSIS封包、runtime smoke和隔离首装。`result.json`保留新installer、native EXE、ASAR、原入口SHA、真实包metadata、seed及runner。公司适配器保持桌面 mandatory policy 未配置；签名模式复用 Core 的 electron-updater 和安装事务，未签名诊断模式保持 publish:null。构建回执的`actualNativeUpdateAcceptance`恒为false。

可选 `native_acceptance_bundle_url` / `native_acceptance_bundle_sha256` 用于批准的 R9 Native 验收。URL限定OSS `client-release/verification/<sha256>/<name>.tgz`，先核整个bundle SHA与tar路径/普通文件类型，解包到RUNNER_TEMP。必须含`package/windows-run.mjs`，调用参数为`--build-receipt <absolute result.json> --input <absolute original input> --output <absolute new directory>`。验收脚本可从build的`geaRoot/package.json`解析项目固定Playwright，真实Native正常主进程由bundle负责启动。

bundle失败使job失败。其`receipt.json`须为`status:passed`、`actualNativeUpdateAcceptance:true`，并绑定`buildReceiptSha256`原字节SHA和`inputSha256`。无bundle时仅构建，Native 验收仍未完成。artifact只留R9回执、bundle绑定及`public/`脱敏证据；raw请求和配置由验收目录的隐私合同单独保全。

已完成构建的安装包可通过 `windows_overwrite_artifact_run` 配合这两个 bundle 输入，在新 Windows runner 重跑 Native 验收。该路径核原任务为主线发行、构建步骤成功，且构建源码是当前验证源码的祖先；继续使用原安装包、原构建回执字节和原固定输入，不重新打包或读取签名私钥。Native 路径跳过会先安装目标版本的普通覆盖测试，公钥证书在临时 runner 的 LocalMachine Root 中准备。

归档输入按已验证原构建源码中的合同校验，包括当时的 Core、包数及输入投影，再核对原回执的输入摘要；不为当前要求补写旧输入。原合同文件或匹配依赖不可用时拒绝，不回退到当前校验。当前构建继续采用当前输入合同。

`windows_online_update=true` 与 `windows_overwrite_artifact_run` 配合使用，不能同时提供 Native bundle。它从所选原构建回执冻结目标版本、安装包名和摘要，保留原签名基线，验证运行中客户端通过正式更新源下载并重启安装。安装前核对原包字节、公司证书及频道中的版本、文件名、大小和摘要；正式频道已前移时拒绝，不自动改用新版本。历史在线升级结果仅对应原固定版本，不代表当前候选已完成设备或业务验收。

## 历史 R9 维护与复核

历史签名包覆盖恢复统一由 `r9.mjs` 维护，固定案例输入读 `r9/case.json`。原 bundle 和既有失败记录继续封存；维护版生成新 bundle，不覆盖旧归档。该案例证明隔离 runner 手工覆盖签名安装包后的恢复，不证明运行中客户端的在线更新交接。

```sh
node scripts/windows-complete-local/r9.mjs bundle --output /absolute/new-bundle-directory --upload
node scripts/windows-complete-local/r9.mjs collect --run <completed-run-id> --head <exact-workflow-sha> --bundle /absolute/new-bundle-directory/bundle.json --output /absolute/new-capture-directory
node scripts/windows-complete-local/r9.mjs verify --input /absolute/new-capture-directory
```

`bundle` 要求维护源码已提交，生成可复现的归档并绑定 HEAD。可选上传仅写内容寻址的 verification 路径并核匿名回读。使用生成的 URL、SHA 和案例的原构建 run，向现有 workflow 提交 `windows_overwrite_artifact_run` 与两个 Native bundle 输入，workflow ref 须对应同一个 HEAD。

`collect` 使用 gh 在线保存任务、原构建来源、artifact 和 Native job 原始日志。成功或失败均只标记采集结果，不给出验收通过。输出目录必须全新，封存目录及其子目录拒绝写入。`verify` 只读这些快照并向 stdout 输出复核结果，不联网、不写入输入目录；需要项目 Node 依赖及系统 unzip。新回执要求 schema 2，既有旧回执保留原义，不追写为新格式。

Native 检查通过 Core 公开只读插件清单及两条业务路由取样，等待后重新读取并核对 owner、状态和路由；退出必须收到真实进程退出、code 0 且未强杀。合成 Session JSONL 和草稿标记文件只证明相应夹具保留。配置检查比较 YAML 解析后的值，仅允许 Core proof 改变，不声称文件字节保持不变。真实 Session/UI 草稿、员工设备、首次证书交互、当前配套候选及业务验收继续保留未完成状态。测试入口读 package.json 的 `test:desktop:r9`；源码测试选择和 delivery fixture 的 `test:release-source` 均执行对应行为测试。

## Windows 首次安装证书与在线更新

完整 Windows 构建默认 `windows_signed=true`。首次安装内置 `desktop/build/codesign.cer` 和公钥导入脚本。安装器保持 Core 的当前用户安装模式，在解压新程序前检查 `CurrentUser\Root`，缺少证书时向用户说明信任变更，经确认后导入。已信任时不再提示；首次静默安装缺少信任时直接失败。卸载不移除证书，避免破坏同一签名者的其他安装。

签名构建要求构建机提供 `GEA_WINDOWS_PFX_FILE` 和 `GEA_WINDOWS_PFX_PASSWORD_FILE` 两个路径。PFX 必须与仓库内置的公钥完全一致。签名器在有管理员权限的构建机上将公钥导入 LocalMachine\Root，用于无人值守验签，并检查 Windows 验签状态、签名者和时间戳，失败即中止。私钥和密码不进入应用、更新清单或构建 artifact。`windows_signed=false` 只用于原未签名诊断构建，不启用在线更新。

使用 SimplySign 时，签名机须先登录并在当前用户的 `My` 证书库中看到指定代码签名证书。`windows_store_signing=true` 使用受限 `windows-certum` 环境建立会话，通过 `GEA_WINDOWS_STORE_CER_FILE`、`GEA_WINDOWS_STORE_CERT_SHA1` 和 `GEA_WINDOWS_SIGNTOOL` 固定公开叶证书、指纹和 SignTool 路径。Windows 校验公共信任链，安装器省略旧公司证书的导入步骤。

GitHub 构建从仓库 secrets `GEA_WINDOWS_SIGNING_PFX_BASE64`、`GEA_WINDOWS_SIGNING_PASSWORD` 读取私钥材料，写入 runner 临时目录，结束后删除。仓库不包含这些 secret；配置这些值和正式发布由发行负责人办理。手工 Windows 构建可直接设置本地路径，无需上传私钥。

公司包装层复用对应 Core 的官方更新入口、版本比较、下载、发布者校验、差分下载和安装重启。构建产物为签名 EXE、配套的 `.blockmap` 和更新清单。0.2 收集 `nightly.yml`，Windows 0.4 收集 `stable.yml`，跨代首包显式传 `fromNightly: true` 同时保留两份同字节清单。签名构建另核完整交付 `release-plan.json`。正式分发使用[统一交付入口](../desktop-release.md)，同时发布安装包和更新文件，保留旧版本供差分下载。构建始终使用 `--publish never`。

已安装版在 `win-x64/` 按旧发布者验签。换证时用 `windows_certum_bridge=true` 生成沿用旧签名的过渡安装包，安装后通过官方更新器从 `win-x64-certum/` 按 Certum 证书发布者校验后续版本。新证书安装包绑定新频道。过渡版发布前，使用实际已发布的旧版验证两次自动升级和数据保留，并先发布、读回版本号更高的新证书安装包。旧频道保留过渡版供延迟更新的客户端取得。

`windows_certificate_test=true` 单独执行 Windows 机器证书库导入、重复导入、PFX 签名与时间戳夹具，使用临时测试证书，不使用正式私钥。它不构建完整桌面、不访问业务，也不证明真实旧版到新版升级。当前用户根证书导入可能出现 Windows 系统确认，保留给员工首次安装交互。完整 NSIS 安装、真实公司证书签包及真实客户端更新仍需各自验收。

`windows_update_acceptance=true` 在 Windows runner 上复用 Core 的真实下载、发布者及负向验签夹具，并从固定的 `20261102.2` 未签名版覆盖安装到本次签名版，按构建回执定位新版 EXE，覆盖产品更名后的版本、签名及原有用户文件保留检查。它使用临时构建机，不代表员工设备或生产业务验收。

Windows 界面使用 Synear GEA，内部主程序名沿用 `GEA Desktop.exe`。官方安装器按注册目录和主程序文件确认既有安装，保留该文件名使旧版覆盖升级与已有快捷方式继续匹配；安装目录归属、签名和用户文件保留检查继续执行。
