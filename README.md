<div align="center">

# ⚡ dsh-ollama-usage

**Ollama Cloud 用量余量可视化 · DeepSeek Harness 插件**

[![npm version](https://img.shields.io/npm/v/dsh-ollama-usage?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-ollama-usage)
[![npm downloads](https://img.shields.io/npm/dm/dsh-ollama-usage?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-ollama-usage)
[![license](https://img.shields.io/npm/l/dsh-ollama-usage?style=flat-square)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square&logo=node.js)](package.json)
[![GitHub release](https://img.shields.io/github/v/release/SeverusZh/dsh-ollama-usage?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-ollama-usage/releases)
[![GitHub stars](https://img.shields.io/github/stars/SeverusZh/dsh-ollama-usage?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-ollama-usage)
[![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.2%20%2F%200.3.0--rc.4-blue?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

</div>

可视化你的 **Ollama Cloud** 用量余量 —— 每 5 小时会话用量 + 周用量，
侧边栏极简双横条常驻显示，插件详情页完整面板，Key 与快照持久化，自动刷新。

*Ollama Cloud usage & remaining-quota visualization for DeepSeek Harness —
5-hour session + weekly quota, always-visible sidebar bars, a full panel on the
plugin's own detail page, persisted credentials & snapshots, auto-refresh.*

---

## ✨ 功能特性 / Features

| 能力 | 说明 |
| --- | --- |
| 🎯 **会话用量（每 5 小时）** | Ollama Cloud 的 5 小时会话配额，置顶展示「已用 X% · 剩余 Y%」 |
| 📅 **周用量（Weekly）** | 本周配额进度，与会话用量并排展示 |
| 🎨 **侧边栏双横条** | 极简透明风格：会话 5h **淡紫** + 周用量**深紫**，各带百分比数字，悬停显示详情，每 60 秒自动更新（窄栏自动隐藏） |
| 🖥️ **插件详情页完整面板** | 渲染在「插件列表 → dsh-ollama-usage」页面的描述与组件行之间：会话/周用量进度条、会话与周重置倒计时、最近 5 条会话用量历史；卡片化分区，带加载 / 错误 / 成功状态提示 |
| 💾 **持久化** | API Key 与用量快照写入 `$DSH_HOME/storages/ollama-usage/usage.json`（权限 600，保留 24 条历史），跨对话 / 重启自动恢复 |
| 🔄 **自动刷新** | Host 每 10 分钟自动查询（页面关闭也持续）；Key 失效（401）自动清除并提示 |
| 🔑 **登录引导** | 未登录时一键打开 [ollama.com/settings](https://ollama.com/settings) 登录、到 [settings/keys](https://ollama.com/settings/keys) 创建 API Key；兼容旧版 CLI 的 `~/.ollama/auth.json` |

限额进度数据来源于 Ollama 官方接口 `GET https://ollama.com/api/balance`
（`included.session` / `included.weekly` 的 `remaining_percent` 与 `resets_at`），
与 [ollama.com/settings](https://ollama.com/settings) 页面一致。

> **v0.1.11 修复**：Ollama 在 2026-10 把 `GET /api/usage` 改为只返回按小时/天的
> 请求量分桶，不再包含 `limits.session` / `limits.weekly`，旧版本因此把两个百分比
> 解析成 `null` —— 面板显示「暂无数据」、侧边栏双横条显示「—」。
> 现在限额进度改由 `/api/balance` 提供（`已用 = 100 - remaining_percent`），
> 重置倒计时也直接使用接口下发的真实 `resets_at`。

## 📦 安装 / Install

```bash
dsh plugin --profile web add dsh-ollama-usage
dsh --profile web
```

> 也可手动把 `dsh-ollama-usage` 加入 profile `package.json` 的
> `dsh.profile.bundles` 后重启。

## 🚀 使用 / Usage

1. 打开 **插件列表 → dsh-ollama-usage**（面板渲染在该页面的描述与组件行之间）；
2. 未登录时按面板指引：登录 [ollama.com](https://ollama.com/settings) →
   [settings/keys](https://ollama.com/settings/keys) 创建 API Key →
   粘贴并点 **检测**（或终端 `ollama signin` 后点 **重新检测本地凭证**）；
3. 检测成功后即持久化，展开侧边栏即可看到底部双横条，面板可随时查看详情与历史；
4. 不再需要时点 **清除已存 Key** 移除本地凭证（历史保留）。

## 🖼️ 界面预览 / Screenshots

以下截图来自本地一次性预览实例，示例数据仅用于演示：

![插件详情页用量面板](docs/assets/screenshots/config-panel.png)

![插件详情页用量面板暗色主题](docs/assets/screenshots/config-panel-dark.png)

![侧边栏用量双横条](docs/assets/screenshots/sidebar-bars.png)

## 🔒 数据与隐私 / Privacy

- 仅向 `https://ollama.com/api/balance` 发送带 Bearer 的查询请求；
- Key 以明文保存在本机 `$DSH_HOME/storages/ollama-usage/usage.json`（权限 600，
  与 `~/.ollama/auth.json` 同等级信任），随时可清除。

## 🏗️ 架构 / Architecture

```
┌──────────────────────────┐        ┌─────────────────────────────┐
│  browser (client bundle) │  RPC   │  host (lib/index.js)        │
│  lib/client.js           │◄──────►│  webServer /ollama-usage    │
│  · sidebar dual bars     │ 信封协议 │  · fetch api/balance(Bearer)│
│  · settings panel        │        │  · $DSH_HOME 持久化(0600)   │
│  · login guidance        │        │  · 10min auto-refresh       │
└──────────────────────────┘        └─────────────────────────────┘
```

- 宿主入口 `lib/index.js`：ESM，导出 `name` + 默认插件；`webServer` 前缀路由 +
  Connection RPC 信封协议（`check` / `snapshot` / `forget` / `auth-state`）。
- 客户端入口 `lib/client.js`：`window.__ModuleLoader__.load` bundle，经
  `connection.rpc.call('/ollama-usage', endpoint, payload)` 与宿主通信。
- 接线：`cordis.patch.yml`（Loader 行）+ `package.json` 的
  `dsh.bundle.patch` / `dsh.client` 声明。

## 🧩 兼容性 / Compatibility

DSH 0.2.1 起兼容门禁优先读取 `engines.dsh`。当前版本 **0.1.18-beta.1** 声明 **`engines.dsh: ">=0.1.7-rc.1"`**（无上限），`dshhub.compatibility.dsh` 同为 `>=0.1.7-rc.1`，`engines.node` 保持 `>=20`；`@deepseek-ai/dsh-home-paths` peer 使用 `>=0.1.7-rc.1 || >=0.2.0-rc.1 || >=0.2.1-rc.1 || >=0.2.3-alpha.3 || >=0.3.0-rc.4 || >=0.4.0-alpha.1`，让 npm 默认规则也能解析 0.4.0-rc.2 与旧预发布宿主。宿主与客户端插件通过 Cordis 子 fiber 同时等待 `std:timer`（DSH 0.4.0-rc.2 / 0.4.0-alpha.1）与旧宿主 `timer` 服务键（0.3.0-rc.4），并按 `includePrerelease` 规则通过 0.4.0-rc.2 兼容门禁。当前版本实测覆盖下表三版；`dsh.compatibility.dshReleases` 中的旧版本兼容声明沿用原范围保留，本轮未逐一复测，更低版本由历史插件版本支持。

### 当前版本实测（0.1.18-beta.1）

| DSH 版本 | 状态 |
| --- | --- |
| 0.3.0-rc.4 | ✅ 兼容门禁 + 隔离宿主加载 / RPC / 客户端 bundle / 卸载 + 旧 `timer` 服务键无头浏览器实测 |
| 0.4.0-alpha.1 | ✅ 预发布：兼容门禁 + 隔离宿主加载 / RPC / 客户端 bundle / 卸载实测 |
| 0.4.0-rc.2 | ✅ 兼容门禁 + 隔离宿主加载 / RPC / 客户端 bundle / 卸载 + `std:timer` 定时器与无头浏览器用量面板实测 |

> 只列出**实际跑过**的版本；未实测的不列。DSH 0.4.0-rc.2 / 0.4.0-alpha.1 为上游预发布版本（rc.2 对应上游 tag `dsh-v0.4.0-rc.2`，commit `29eacede`）。
>
> 0.4.0 宿主 Node 要求为 `^24.22.3 || >=26.13.1`；本插件自身 `engines.node` 仍保持 `>=20`，避免抬高旧版 DSH 用户的最低 Node 要求。`dsh.client.inject` 按 0.4 清单语义列出客户端服务提供方包名（信息性模块依赖），Cordis 服务依赖仍由 `lib/client.js` 的 `exports.inject` 声明。

### 历史实测记录（由当时插件版本验证）

| DSH 版本 | 状态 |
| --- | --- |
| 0.1.5-rc.1 | ✅ 历史实测通过（低于当前最低限，当前版本不可安装） |
| 0.1.5-rc.2 | ✅ 历史实测通过（低于当前最低限，当前版本不可安装） |
| 0.1.6-alpha.2 | ✅ 历史实测通过（低于当前最低限，当前版本不可安装） |
| 0.1.7-rc.1 | ✅ 历史实测通过 |
| 0.1.7-rc.2 | ✅ 历史实测通过 |
| 0.2.0-rc.1 | ✅ 历史实测通过 |
| 0.2.1-rc.1 | ✅ 历史兼容门禁 + 探针通过 |
| 0.2.1-rc.2 | ✅ 历史兼容门禁通过 |
| 0.2.3-alpha.3 | ✅ 历史三组测试脚本 / 隔离实例 snapshot 实测 |

v0.1.18-beta.1 是面向 DSH 0.4.0-rc.2 的预发布 beta（按仓库政策只通过 npm beta 渠道分发，不动 `latest`）；当前声明支持 DSH **≥0.1.7-rc.1**，本轮实测见上表，更低版本请使用对应时期最后兼容的旧 npm 版本（如 **0.1.5**）。

## 🛠️ 开发 / Develop

### 测试 / Tests

```bash
npm test   # bridge-smoke → balance-parse → rpc-envelope-alpha4 → client-contract → cordis-lifecycle → refresh-lifecycle → state-consistency → package-contents → package-compat → release-channel → isolation
```

每个测试脚本（含直接 `node test/<script>.mjs` 单跑）都会在加载被测代码前创建并校验本轮独占的 `HOME` / `DSH_HOME` / XDG / 临时目录，正常与异常退出只清理本轮目录；网络请求经本地 fetch 替身，未预期请求直接拒绝并记录。

- `test/bridge-smoke.mjs`：路由注册与 `auth: 'required'`、`resolveDshHome`、no-token、本地替身
  401 / 网络错误、持久化读写与清理、snapshot / forget / auth-state、非法信封 / 请求方法与 Host 校验。
- `test/balance-parse.mjs`：`/api/balance` 解析回归（不联网，fetch 替身）。用真实
  响应体驱动 `check`，断言 5h / 周百分比换算、`resets_at` 透传、持久化与历史追加，
  以及无限额套餐 / 非 JSON / 401 / 403 / 网络异常各分支。
- `test/rpc-envelope-alpha4.mjs`：逐端点通过 alpha.4 的 Connection RPC 信封校验器。
- `test/client-contract.mjs`：客户端 bundle 注册、三个 slots、`connection.rpc.call` 数据通道、
  详情面板 effect 真实执行、异常 RPC 降级、缺失连接与卸载时定时器清理。
- `test/cordis-lifecycle.mjs`：真实 Cordis + Timer 服务下的路由/定时器生命周期、卸载与重载清理、重叠实例路由交接与两种卸载顺序、周期回调刷新与旧 `timer` 服务键兼容。
- `test/package-contents.mjs`：`npm pack --dry-run` 包内容白名单检查。
- `test/package-compat.mjs`：严格 SemVer、锁文件与 `engines.dsh`/peer 兼容范围、无 `prepack`/`postpack` 钩子、提交 marker 与包内标记一致及并行 `npm pack` 零源文件污染。
- `test/release-channel.mjs`：resolve/publish/release CLI 离线矩阵（前导零、严格版本源、单一 404 判定、已有 Release 校验、通道配对与退出码传播）及 workflow 结构检查；`state-consistency` 覆盖双水印并发、锁回收、persist-failed 与旧格式迁移。
- `test/isolation.mjs`：在全新父沙箱中放置合成哨兵并有针对性地直接运行各测试脚本，验证调用者
  `HOME` / `DSH_HOME` 未被改动、正常与异常退出都清理本轮目录。

真实宿主冒烟（在隔离临时目录安装指定 DSH 与最终 tgz，验证加载、`std:timer`/`timer` 注入、认证、RPC、客户端 bundle 与卸载；断言失败也走统一清理，并在退出前释放子进程与端口）：

```bash
DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js DSH_TGZ=./dsh-ollama-usage-0.1.18-beta.1.tgz node test/host-smoke.mjs
DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js DSH_TGZ=./dsh-ollama-usage-0.1.18-beta.1.tgz DSH_SMOKE_INJECT_FAILURE=after-start DSH_SMOKE_PORT=21520 node test/host-smoke.mjs
```

### 构建与发布 / Build & Publish

```bash
npm install                 # 安装测试依赖(目标 DSH 版本的 home-paths / Cordis / Timer)
npm test                    # 冒烟测试(见上)
npm pack                    # 本地打包检查
npm publish --tag beta      # 0.1.18-beta.1 等 beta 预发布只走 beta,不动 latest(release.yml 按版本自动分流)
```

## 📄 许可证 / License

[MIT](LICENSE) © 2026 dsh-ollama-usage contributors
