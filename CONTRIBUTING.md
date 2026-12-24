# 贡献指南 · dsh-ollama-usage

感谢你愿意为本项目做出贡献！

> Ollama Cloud 用量余量可视化（DSH 插件）：展示每 5 小时会话用量与周用量。

---

## 开始之前

- **环境**：Node.js **>= 20**
- **包管理器**：**npm**（仓库带 `package-lock.json`） —— 请勿混用其它包管理器（会产生不同的依赖解析与锁文件）。
- **克隆与安装**：

  ```bash
  git clone https://github.com/SeverusZh/dsh-ollama-usage.git
  cd dsh-ollama-usage
  npm ci
  ```

## 本地开发

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm test` | 测试（`bridge-smoke` → `balance-parse` → `rpc-envelope-alpha4` → `client-contract` → `cordis-lifecycle` → `package-contents` → `isolation`，各脚本自建隔离环境） |

### 目录结构

- `lib/index.js` — host 半（数据面 / 余额读取）
- `lib/client.js` — 客户端半（界面展示）
- `test/` — `bridge-smoke.mjs`、`balance-parse.mjs`、`rpc-envelope-alpha4.mjs`、`client-contract.mjs`、`cordis-lifecycle.mjs`、`package-contents.mjs`、`isolation.mjs`、`host-smoke.mjs` 与 `sandbox.mjs`
- `mcp-github.example.yml` — 示例配置

## 测试要求

解析与数据面改动必须附带测试，并保留一个可复现的输入样本。

- 提交 PR 前请**本地跑通全部命令**，并在描述里贴真实输出。

## 注意事项

- 任何测试入口（含直接 `node test/<script>.mjs` 单跑）都必须在加载被测代码前自建并校验本轮独占的 `HOME` / `DSH_HOME` / XDG / 临时目录，正常或异常退出只清理本轮目录，不得改写调用者主目录；网络请求必须通过本地离线替身，未预期请求应拒绝并记录。
- 上游接口（余额 / 用量）的解析改动，请附**真实的响应样本**（脱敏后）作为证据。

---

## DSH 版本兼容

本插件跑在 DeepSeek Harness（DSH）之上，**兼容性由 `package.json` 里的 peer 声明决定**，
不是靠文档承诺。

### 兼容门禁的机制

DSH 启动时会检查插件的 `peerDependencies`：对 `@deepseek-ai/dsh` 与
`@deepseek-ai/dsh-*` 前缀的条目做 **`includePrerelease: true` 的 semver 校验**。
任一不满足当前宿主版本，DSH 会**跳过整个插件**（并在日志里提示可用
`dsh plugin allow-version` 做精确版本豁免）。

> 注意：`@deepseek-ai/cordis` **不参与**该门禁（前缀不匹配），所以不要靠它表达 DSH 兼容性。

### 范围写法

采用**无上限的 `>=<最低实测版本>`**（当前为 `>=0.1.7-rc.1`），而不是 `^0.x`：

- `^0.1.7-rc.1` 在 semver 里只覆盖 `0.1.x`，宿主每次跨 minor（如 0.2.0）都会重新触发门禁；
- `>=0.1.7-rc.1` 在**实测兼容**的前提下覆盖后续版本，避免每个宿主小版本都要改一次。

改这个范围属于**对外承诺**，必须有实测支撑（见下）。

### `dsh.compatibility.dshReleases` 兼容矩阵

`package.json` 里的 `dsh.compatibility.dshReleases` 用于声明**逐版本**的兼容状态
（DSH 市场/收录方会读它）。填写纪律：

- **只填你真正实测过的版本**，标 `compatible`；
- 未实测的**不要填**，也不要标 `compatible`——宁可留空，不可虚标；
- 升级宿主后，先按上面的命令实测，再补矩阵条目。

## 提交与分支约定

- **commit 信息用中文**，说清「改了什么、为什么」；一个提交做一件事。
- **分支**：迁移/开发用 `dev-<DSH 版本>`（例如 `dev-0.2.1.alpha.2`）；**发版走 `main`**。
- 不要把 `main` 与 `dev-*` 互相强行同步——两者承担不同职责，落后/领先是正常状态。

## 维护者发布流程

1. **先在 `dev-<DSH 版本>` 分支验证**，通过后发 **npm beta**：
   ```bash
   npm publish --tag beta   # 绝不动 latest
   ```
2. **`latest` 只跟随 DSH 的 rc 版**：
   - 面向 DSH **alpha / next 线**的适配**只发 beta**，不进 `latest`；
   - 等对应 DSH 走到 **rc** 阶段，再正式发布。
   > 原因：alpha/next 线接口仍在变，把 `latest` 绑上去会让普通用户被兼容门禁拦在门外。
3. **正式版**（进 `latest`）需要：bump `package.json` 版本 + 写 `CHANGELOG.md` 对应段落
   + 打 git tag + 建 GitHub Release + `npm publish`（默认 latest）。
4. **beta 提交只 bump `package.json`，不写 CHANGELOG 段落**（正式版才写）。
   > `release.yml` 仅由 `v*` 标签触发正式发布（默认 `latest`），并拒绝含预发布后缀的版本号；
   > alpha/beta 适配不要打 `v*` 标签，按第 1 步在验证通过的 `dev-<DSH 版本>` 分支上手动执行
   > `npm publish --tag beta`，始终保持 `latest` 不变。

## 提 PR

- 一个 PR 只做一件事，范围尽量小。
- 在描述里讲**为什么**（动机 / 现象 / 根因），实现细节让 diff 自己说话。
- **附可复核的证据**：跑了什么命令、实际输出是什么。不要只写「已测试通过」。
- 改到 `peerDependencies` / 兼容矩阵的 PR，请附上对应宿主的实测结果。
- CI 必须全绿（有 CI 的仓库）。

## 许可证

本项目基于 **MIT** 许可证。提交贡献即表示你同意以相同许可证发布你的改动。

