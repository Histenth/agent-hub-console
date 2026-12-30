# AgentHub Console

AgentHub Console 是一个面向 Windows 的多 AI 平台协作工作台：把 DSH、Codex、WorkBuddy 和豆包的会话、项目、任务、额度、规则与技能放在一个界面里管理，同时保留各平台自己的真实登录、原生窗口和原生会话。

> 这是公开版。应用代码来自 2026-12-30 的测试版最新工作树，不包含测试版的个人项目、个人产出、会话、账号或凭据、业务规则。公开仓额外保留独立的公开版启动脚本、发布检查脚本和干净的 `starter-home`；初始化模板只随附少量通用规则与六个通用技能。

## 功能

- **四平台适配**：DSH（ACP）、Codex（官方 CLI）、WorkBuddy 和豆包（原生桌面会话）。平台登录、账号与凭据留在各自平台，不进入 AgentHub 仓库。
- **项目与对话工作区**：项目树、会话、任务卡、规则和技能；每个对话可以固定自己的主 Agent、子 Agent 编排、模型与推理强度，并以分栏方式查看主对话、子 Agent 记录、任务进度和工作单。
- **多 Agent 派发**：主 Agent 通过 MCP / CLI 把子任务交给其他平台；派发前检查目标、能力与额度；WorkBuddy 与豆包使用各自原生会话。派发使用持久化回执，结果不明时不会自动重发。
- **工作单与验收**：版本化工作单、交付、通过 / 退回、人工投递、决策门、冻结与显式恢复、停止和转交的人工确认。受保护动作必须由真实用户在 AgentHub 界面确认，模型不能代签。
- **平台目标与循环**：宿主维护平台 Goal、计划和 Worker 事件；主 Agent 可通过 `agenthub_goal`、`agenthub_plan` 等工具读取目标状态、维护待办并领取或验收交付。自动循环的实际执行依赖本机平台应用与权限。
- **平台会话归档**：可按平台归档原生会话并只读查看；归档保存在 AgentHub data home 的 `记忆/平台会话/`，不修改平台原始数据。
- **规则与技能**：位于 data home 的 `通用/规则`、`通用/技能`；可在界面查看规则与技能，并把所选技能分发给子任务。
- **额度与预警**：读取平台余额并缓存刷新；低额、耗尽、待核实与读取失败保持不同语义，未知额度不会被当作充足。
- **桌面与原生桥接**：DSH 和 Codex 直接接入 AgentHub MCP 工具；WorkBuddy 通过其 MCP Hub，豆包通过本机 CLI 桥接；支持原生会话预览、图片与文件附件。

## 快速开始

要求：Windows 10/11、Node.js 22+；需要实际使用的平台已安装并登录。

```powershell
npm install
Copy-Item .env.example .env
npm run desktop:launch:public
```

`desktop:launch:public` 会先构建桌面页面，再启动公开版：在便携目录中直接使用上一级的 `data/`；从单独源码检出运行而没有便携目录时，会把 `starter-home` 复制到独立的数据目录（默认 `%USERPROFILE%\AgentHubConsole-public`，可用 `AGENTHUB_PUBLIC_HOME` 覆盖）。它使用独立的 Electron userData（默认 `%USERPROFILE%\AgentHubConsole-public-userdata`，可用 `AGENTHUB_PUBLIC_USER_DATA` 覆盖），不会读取本地测试版的项目、技能、账本或 `.env` 私有路径。已有公开 home 不会被覆盖。

桌面任务室需要 DSH 的桌面运行时；如果不在标准安装位置，用 `.env` 里的 `DSH_DESKTOP_ROOT` 或 `AGENTHUB_DESKTOP_RUNTIME_DIR` 指定。平台的常见安装目录会自动探测，也可以按 `.env.example` 用环境变量覆盖。WorkBuddy 与豆包需要先在原生应用里打开并登录。

开发 / 本地运行：把 `starter-home` 复制到仓库外的某个数据目录，把 `.env` 的 `AGENTHUB_HOME` 设为它的绝对路径，然后执行：

```powershell
npm run desktop:build
npm run desktop:launch
```

本地测试版可以把自己的项目、会话、私有技能和账本留在它自己的 `AGENTHUB_HOME`；不要把这些内容复制进公开仓库。

## 数据目录

```text
AGENTHUB_HOME/
  协作/bus/projects/<project>/      项目、任务卡、文档、交付物
  通用/规则/                       通用规则（Markdown）
  通用/技能/<skill>/SKILL.md       技能（front matter + Markdown）
  平台/                            可选的平台项目规则
  机器/state/agent-console/        共享的额度 / 自动缓存状态
  记忆/平台会话/                   可选的平台会话归档
```

`starter-home/` 是公开版初始化模板：六条通用规则、六个通用技能、空项目库和说明。会话索引、窗口运行时、活动日志和受保护编排账本在 Electron 的用户数据目录（例如 `%APPDATA%\AgentHub Console`），不在 Git 仓库内。

## 随附规则与技能

`starter-home/通用/规则/` 包含六条通用规则：通用工作约定、自主执行与确认边界、运行内存安全、交付契约、工程原则、用户反馈拆解。`instructions/feedback-decomposition.md` 负责把口语反馈转成可验证任务并分类处理。

`starter-home/通用/技能/` 只随附以下通用技能：

| 技能 | 用途 |
|---|---|
| `apple-design` | 基于 Apple Human Interface Guidelines 的 UI / 交互评审（MIT，第三方） |
| `doc-sync` | 多位置文档的单一事实源与同步检查 |
| `feasibility-check` | 证据驱动的可行性与最小成本分析 |
| `ia-design` | 信息架构、页面状态与闭环检查 |
| `prd-analysis` | 需求归因、最小方案与双视角 PRD |
| `req-triage` | 先归因再谈方案的需求分类 |

`apple-design` 来自 [dickwu/apple-design-skill](https://github.com/dickwu/apple-design-skill)，按 MIT 许可证分发；许可证与来源见 `starter-home/通用/技能/apple-design/LICENSE` 和 `ATTRIBUTION.md`。其余技能是通用工作方法，不包含个人项目、客户材料或业务规则。

## 隐私与发布检查

公开仓库的当前工作树和公开历史不包含：

- 个人项目、个人对话、任务卡、产物、活动记录或本机用户绝对路径；
- `research/`、`spikes/` 开发记录和测试会话；
- `.env`、用户数据目录、平台登录凭据、余额或活动日志；
- 个人或业务技能、依赖私人知识库的规则。

个人或业务技能请只放在自己的 data home。`.env`、日志、项目内 `.agenthub`/`artifacts`、编排账本、`cache-backups/`、`research/`、`spikes/` 等已被 `.gitignore` 排除；不要把它们复制进仓库。

发布前运行：

```powershell
npm run release:check
```

它会检查 `starter-home` 的项目库为空、技能目录只包含上述批准的通用技能，并拒绝 `.env`、`.agenthub`、制品、日志环境、研究记录、编排账本、构建产物等私有运行数据。

## 验证

```powershell
npm run release:check
npm run typecheck
npm run desktop:build
$files = Get-ChildItem scripts -Filter *.test.* | ForEach-Object FullName
node --test @files
```

测试使用临时目录、临时项目和模拟平台适配器；真实平台功能需要本机已登录相应应用并满足自动化条件。

## 文档

- [架构](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [设计](docs/DESIGN.md)
- [前端交互 V1.6](<docs/AgentHub 多 AI 协作工作台 前端交互 V1.6.md>)
- [后端机制 V1.6](<docs/AgentHub 多 AI 协作工作台 后端机制 V1.6.md>)

## 已知限制

- 桌面原生窗口与平台自动化以 Windows 为主要目标；原生平台必须已安装、已登录并处于可自动化状态。平台版本或界面变化可能使个别自动化步骤失效。
- WorkBuddy / 豆包通过原生窗口自动化工作；如果用户正在操作或平台卡在弹窗/未就绪状态，需要先处理原生应用。
- AgentHub 不是操作系统级沙箱。受保护动作的确认流程只约束通过内置 MCP / CLI 或界面发起的动作；Agent 直接写文件的能力仍由宿主授予的权限决定。
- 保护账本是应用程序用户数据目录下的本地文件，不是经过签名或远程认证的审计账本；具备该目录写权限的进程可以改写它。
- 平台 Goal / 自动循环、归档和原生会话预览依赖本机平台状态；平台不可用时会明确报错或保持待处理，不会伪造完成结果。

## License

本项目采用 **MIT + NO CLAUDE License（MITNC-1.0）**，SPDX 标识 `LicenseRef-MITNC-1.0`；完整条款见 [LICENSE](LICENSE)。除 Anthropic, PBC 及其关联方、代表其行事的人员，以及由其运营或控制的 Claude、Claude Code 等产品外，其他人保留与 MIT 等价的复制、修改、分发、再许可和商用权利。

该许可证是 **source-available**，不是 OSI 批准的开源许可证。许可证模板来自 [the-shop/mitnc（MITNC-1.0）](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE)。

第三方技能 `apple-design` 仍按其自带的 MIT 许可证分发，见 `starter-home/通用/技能/apple-design/LICENSE`，不受本项目许可证改变。
