# 强制更新规则

规则源文件为 `config/update-policy/stable.json` 和 `config/update-policy/test.json`。发布命令只写公司 OSS 的 `update-policy/stable.json` 或 `update-policy/test.json`，不修改安装包和现有更新频道。仓库默认文件没有启用任何限制。

桌面和插件分别配置，每条规则有独立的 `enabled`。下面仅说明格式，版本号为示例，不能直接作为生产规则发布。

```json
{
  "schema": 1,
  "channel": "test",
  "revision": 2,
  "desktop": [
    {
      "id": "desktop-data-fix",
      "enabled": false,
      "platform": "all",
      "restrictedVersions": ["1.2.3"],
      "minimumVersion": "1.2.4",
      "reason": "当前版本的数据读取存在问题，请更新后继续。"
    }
  ],
  "plugins": [
    {
      "id": "workbench-data-fix",
      "enabled": false,
      "packageName": "@cleverc2200/dsh-agent-workbench",
      "restrictedVersions": ["1.2.3"],
      "minimumVersion": "1.2.4",
      "reason": "当前插件版本的数据读取存在问题，请更新后继续。"
    }
  ]
}
```

- `restrictedVersions` 精确匹配实际版本，支持多个版本，不支持通配符。所有受限版本必须低于 `minimumVersion`。
- `platform` 支持 `all`、`win32`、`darwin`。插件按发布包名识别，不按展示名称识别。
- 修改、启用、停用或恢复旧内容都要增加 `revision`。同一修订号不能承载不同内容，低修订不能覆盖高修订。
- 停用使用 `enabled: false`，不需要删除规则。规则 ID 保持稳定，不用于其他问题。

## 发布

在已按项目统一入口准备依赖的源码环境运行。首次分发支持强更的客户端之前，必须先发布两份空规则并确认匿名读取成功，避免客户端在没有缓存时因远程拒绝访问而停止业务。`--check` 只做本地格式校验，不访问网络。预览和发布会读取现有远程规则；只有 `--publish` 写入。预览和发布都校验已启用规则是否存在符合最低版本要求的更新候选，桌面读取现行自动更新 feed。Windows 检查旧签名过渡入口可用，并以当前 Certum 入口校验目标版本；过渡版负责将旧签名客户端接到现行更新源，不必达到业务最低版本。macOS 核对当前签名发布入口。不会使用已停用的 raw 桌面频道清单。规则的 stable/test 分流不改变客户端自身的更新来源。

```sh
node scripts/update-policy.mjs --file config/update-policy/test.json --check
node scripts/update-policy.mjs --file config/update-policy/test.json
node scripts/update-policy.mjs --file config/update-policy/test.json --publish
```

正式规则将文件替换为 `config/update-policy/stable.json`。实际发布需要当前任务对目标频道的有效授权，以及环境变量 `OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。不把凭据写进 JSON、命令参数或仓库。同一机器通过发布锁串行执行，并在上传前再次核对 ETag，发现变化立即拒绝。首次发布还启用禁止覆盖同名对象。OSS 普通上传不支持 If-Match，不能保证跨机器并发发布安全；同一频道必须由同一发布负责人串行操作，不与其他机器同时发布。此边界来自 [OSS PutObject 条件参数限制](https://help.aliyun.com/zh/oss/user-guide/0017-00000245)。命令成功回读原字节后才报告 `published`。响应不确定时先重跑预览，核远端内容，不能盲目提高修订号重发。

## 生效与恢复

GEA 在支持更新的运行环境启用规则读取。默认跟随插件更新源的正式或测试渠道；启动配置 `updatePolicyChannel` 可以显式选择 `stable` 或 `test`，不随业务账号切换。在线每 15 秒刷新，执行 GEA 业务操作时复用这段时间内的有效读取。更新、登录、退出和诊断读取保持可用。每条规则停用后，下次成功刷新撤销该条限制；其他规则不受影响。

第一次部署前，规则 URL 返回 404 时不限制业务；已收到过规则后，404、断网、无效内容或旧修订都继续使用最后有效配置。首次读取发生网络故障且没有有效缓存时，本次 GEA 业务操作失败，可重试。缓存不是远程启停的替代品，离线设备无法立即收到停用指令。

命中后会保存待更新状态。同一 Host 进程中，即使安装文件已变化，也不解除限制。重启后还需实际运行的 Host 和 client 版本均达到最低版本。没有 client 的插件只核 Host。未提供编译版本标记的旧插件不能仅凭磁盘安装版本通过验收，需要支持运行版本证明的过渡版本。更新失败可重试或退出，不能直接放行，也不自动重放业务写入。

本次拦截范围为经过 GEA 的业务页面、业务工具与对应受控执行。桌面规则及 Workbench、Manage、GEA 基础包规则限制这组业务能力；独立插件规则按能力声明的来源定位，只限制所属插件。没有经过 GEA 的第三方功能和 Core 自有功能不由此规则授权或拦截。没有这套代码的旧桌面也不能通过远程 JSON 获得强更能力，须先分发支持规则的版本。

## 验证入口

```sh
node --test tests/update-policy.test.mjs
gh workflow run company-update.yml --ref <候选分支> -f update_policy_native=true
```

Windows 验收在 GitHub windows-2025 的隔离窗口运行，使用固定 Core、测试插件包和候选应用版本，覆盖规则启停、安装与进程重启。回执和截图保存在工作流 artifact。客户端候选通过 ASAR 切换，不等同于签名安装器整包升级验收。

发布配置与源码交付是两件事。源码合并、单元测试通过不表示规则已发布，也不表示 Windows/macOS 安装重启已验收。
