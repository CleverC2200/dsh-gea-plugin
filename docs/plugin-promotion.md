# 插件正式频道发布

正式频道写入就是上线。正式发布使用合并主线的 `scripts/plugin-promotion/index.mjs` 与发布工具的 `promote` 命令。仅测试发布不授予正式发布权限。保留桌面端独立验收和换证流程。

## 输入

从交付目录执行预检并保留以下文件。频道使用 [plugin-channel.mjs](../scripts/plugin-channel.mjs) 生成，先放置不可变 TGZ 和 release JSON，逐一核对摘要。此阶段保持两条频道不变。主线质量任务需要全部通过。若测试频道还需要其他候选，先协调完整组合。

| 交付目录下的文件                                                       | 要求                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivery/manifest.json` 和 `reception-evidence/ACCEPTANCE.json`       | 同一组三包，归档字节一致且已观察 Host                                                                                                                                                                            |
| `before-stable.json`、`before-test.json`                               | 原频道完整字节                                                                                                                                                                                                   |
| `preflight.json`、`preflight-test.json` 和同名加 `-result` 后缀的 JSON | 两份实际预检输入及通过回执                                                                                                                                                                                       |
| `stable-channel/`、`test-channel/`                                     | 各含 `receipt.json` 及对应 `plugin-detail-<lane>.json`。两组核心包相同，正式有变更的受管包也须以同一摘要进入测试组合。原有差异可保持                                                                             |
| `business.json` 和 `evidence/<摘要>`                                   | 本次受影响路径的可复核结果。每项保留实际证据，文件名为字节 SHA-256。报告含 `status`、`channelSha256` 和非空 `checks`，每项含 `name`、`status` 和 `evidenceSha256`。全部状态为 `passed`，绑定正式频道原始文件摘要 |

业务验收由负责该路径的人核实内容。门禁只检查其声明、文件存在和摘要，不能替代业务判断。变更更新器时还要提供旧版点击、重启、失败恢复与数据保留验证。缺失证据应停止，不能用线上读回补齐。仅摘要和公开发行清单送到 Runner。

频道生成请求的 `references` 仍为三包。新增或变更受管插件、可选个人记忆时，将它们的 `name`、`url`、`sha256` 引用放进 `additionalReferences`。未列出的包保留原引用。变更包仍需在所属仓完成主线合并、CI 与包验收，并将证据纳入本次业务检查。门禁自动查询三包的 GitHub 主线及标签，额外包按完整频道、归档摘要和安装结果验收。

## 放行顺序

以装好依赖的 GEA 主线 checkout 为当前目录，`D` 指向交付目录，`OSS_TOOL` 指向 dsh-plugin-release 的 oss-tool.py。只有两个 promote 步骤使用写凭据，独立进程按需注入。其余命令只需要 GitHub 相应权限。

```sh
node scripts/plugin-promotion/index.mjs candidate "$D"
python3 "$OSS_TOOL" promote test "$D" "$CANDIDATE_RUN"
node scripts/plugin-promotion/index.mjs test "$D" "$CANDIDATE_RUN"
python3 "$OSS_TOOL" promote stable "$D" "$CANDIDATE_RUN" "$TEST_RUN"
node scripts/plugin-promotion/index.mjs readback "$D"
```

每次派发后等该次成功再用它的运行 ID 继续。首次双端用拟上线正式清单和隔离身份，第二次双端从真实测试频道读取并安装。Windows 和 macOS 使用工作流固定的签名桌面基线，升级客户端基线时一起复核版本和安装包摘要。检查真实窗口、安装版本、新进程加载证明和保留样本，未覆盖真实业务登录。PR 只演练线上现有组合，其结果不能用于正式放行。工作流无 OSS 写入权限。

任一输入或主线变化重新冻结并验收。中断先核远端状态。正式频道切换后再从真实来源读回全量包，记录发布版本和异常。若读回失败，停止推广并调查，禁止盲目重写旧版本。工具在写前复查基线，多个发布者仍须串行。持有独立云端写权限的其他程序须另行通过云端授权治理。
