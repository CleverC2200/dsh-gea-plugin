# 库存页面本地开发指南

改全链、基地、分仓或客户库存的界面，先在 **Workbench** 用模拟数据调试。只有需要核对登录、菜单权限或真实库存时，才需要启动 **GEA Host**。页面调试阶段不需要业务配置、账号或第三方侧栏插件。

## 为什么单独拉一个仓跑不起来

库存页面运行在公司的工作台里。**Core** 提供应用框架、会话和 SDK。**Workbench** 负责显示页面、响应点击。**Manage** 提供业务资源和计算逻辑。**GEA Host** 用当前登录人的身份检查权限、执行查询，再把结果交回页面。

以切换分仓日期为例，想看日期是否选中、表格是否刷新，可以给页面一组模拟数据。想查某个账号为什么少了一个仓库，就需要在测试环境里用该账号联调，核对可见范围和实际返回的数据。

## 目录为什么这样放

三个插件仓放在同一个 `integration` 目录下，Core 和上游资源放在它的上一级。仓内依赖按相对路径查找，目录层级和版本都要匹配。

```text
开发目录/
├── official-latest-standard/    公司版 Core 和编译好的 SDK
├── integration/
│   ├── dsh-agent-workbench/    库存页面
│   ├── dsh-agent-manage/       业务资源和计算
│   └── dsh-gea-plugin/         身份、权限和受控查询
└── upstream-inputs/
    └── genui/                  完整源码联调使用的 GenUI 发布产物
```

- **Core** 使用公司仓库 `CleverC2200/deepseek-harness`。按 GEA 的 [CI 版本声明](../scripts/ci-core-policy.json) 选择 `required` 提交，通过 Manage 的 [SDK 准备脚本](https://github.com/CleverC2200/dsh-agent-manage/blob/main/scripts/prepare-official-sdk.mjs) 显式传入该提交。脚本会创建 `official-latest-standard` 并编译 SDK。仅把仓库改成这个目录名，仍会缺少类型和运行文件。
- **GenUI** 在完整联调时按 GEA 的[固定版本清单](../scripts/quality-upstreams.json)准备。已有的源码仓可以保留，`upstream-inputs/genui` 要指向校验通过的发布产物。当前源码组合只需要 Workbench、Manage、GEA 和 GenUI。

## 调页面从哪里开始

准备 Node.js 24 和 Corepack。**先装 Manage 依赖，再装 Workbench 和它的 APS 子项目依赖**。Workbench 会一起打包其他业务模块，缺少 Manage 依赖时，即使只改库存页也可能报找不到 `javascript-lp-solver`。Manage 和 GEA 用 pnpm，Workbench 和 APS 用 npm，各自按仓内锁文件安装。

在 Workbench 根目录运行 `npm run build:plugin`，再用 Playwright 的 Chromium 跑对应页面用例。比如调分仓日期，执行 `node --test tests/fc-data-day.browser.mjs`。

| 页面     | Workbench 源码目录              | tests 下的浏览器用例                     |
| -------- | ------------------------------- | ---------------------------------------- |
| 全链库存 | `business/inventory-qll`        | `qll-category-tree.browser.mjs`          |
| 基地库存 | `business/inventory-aqkc`       | `base-stock-batch-selection.browser.mjs` |
| 分仓库存 | `business/inventory-fc`         | `fc-data-day.browser.mjs`                |
| 客户库存 | `prototypes/inventory-customer` | `customer-inventory-loading.browser.mjs` |

浏览器用例模拟宿主和数据，默认不弹窗。客户库存用例读取构建后的 HTML，改完要重新构建。直接双击 HTML 缺少宿主通信，页面可能一直显示等待连接。

## 什么时候启动 GEA

需要看真实数据时，先准备包含 Web 和原生模块的 Core、四个插件的匹配产物、测试环境配置以及本人获准的账号。完整源码启动目前适用 macOS 或 Linux，Windows 建议用 WSL2。

GEA 的 `pnpm dev` 只监听并编译 Host 和客户端代码。实际启动由 `pnpm start` 读取已核对的插件组合、独立运行目录、测试配置和启动授权，随后在浏览器打开终端输出的本机地址。配置模板见 `gea.config.example.json`，实际配置由联调负责人提供。不要复制他人的登录态或正式客户端目录。

改完页面没生效，先确认 Workbench 已重新构建、当前窗口加载了新产物。页面能打开但数据不对，再核对登录环境、组织权限、日期和查询结果。

具体命令按需查看 [Workbench 本地开发](https://github.com/CleverC2200/dsh-agent-workbench/blob/main/docs/local-development.md)、[GEA 本地开发](local-development.md)、[源码组合](plugin-split-validation.md) 和 [启动准备](window-launch-admission.md)。
