# AGENTS.md — 仓库研发与多智能体协作规范

> 本文件是 `PMBot`、`ArchBot`、`FrontendBot`、`BackendBot`、`ReviewBot`、`QABot`、`DevOpsBot` 在本仓库工作的最高项目级规范。执行任何任务前必须先阅读本文件。

## 1. 项目概览与技术栈

- **项目名称**：trade-keel
- **项目简介**：风控优先的桌面加密交易系统，首站接入 OKX，包含独立 K 线数据服务与 macOS 交易桌面端。
- **产品边界**：K 线服务负责采集、校验、持久化并通过 REST 与 WebSocket 提供行情；交易桌面端负责策略 A/B、手工交易、三种模式隔离、本地风控、订单执行与对账。AI 托管仍是候选方向。
- **K 线服务技术栈**：Go 单二进制 CLI、PostgreSQL、OKX REST/WebSocket；首版单 worker，不引入 Redis。
- **交易桌面端技术栈**：Electron + TypeScript/Node、SQLite，macOS 首发。当前交易执行使用本地沙盘。OKX 实盘与虚拟盘交易尚未接入。
- **凭证与网络**：实盘与虚拟盘凭证使用本机受限 `.env` 并隔离；不授予提币权限；K 线端与交易端按目标分别支持 HTTP、HTTPS 或 SOCKS5 出站代理。
- **当前状态**
  - `services/kline/` 已实现历史行情采集、规范化与幂等入库、OKX 实时收盘采集及 PostgreSQL 迁移。
  - `apps/desktop/` 已实现宿主、受限 IPC、SQLite 迁移、本地模拟撮合与账本、三模式隔离、策略 A v0.1/v0.2 回放、保护与对账及分批退出。
  - 行情数据、T2 执行与桌面 IPC 契约位于 `docs/architecture/`。K2 行情驱动 T2 自动交易尚未接入。

## 2. 目录边界与文件所有权（防并行冲突）

- **交易桌面端产品目录（#14 起生效）**：`apps/desktop/`，由 `FrontendBot` 维护；宿主、窗口与服务状态的边界见 ADR-0008。M4 只在该目录内做“UI / 宿主与风控”进一步拆分，不再改变产品根目录归属。`prototypes/desktop-spike/` 保持冻结参考，不并入产品构建链。
- **K 线服务可写目录（#13 起生效）**：`services/kline/`，由 `BackendBot` 维护。约定结构：`services/kline/cmd/kline/`（单二进制入口，`main` 只做装配）、`services/kline/internal/`（按职责分包，禁止跨包反向依赖）、`services/kline/testdata/`（坏配置与 fixture，不含真实凭证）、`services/kline/go.mod`（独立 Go module，仅标准库起步，新增依赖须在 ADR 记录）。`prototypes/kline-bootstrap/` 保持冻结只读，产品代码不得 import 或复制其包路径；可参考其校验与错误定位纪律。
- **`ArchBot` 专属维护目录与文件（其余 Bot 只读）**：
  - 共享接口契约与架构草案目录：`docs/architecture/`
  - 需求清单目录：`docs/requirements/`（目录规范由 `ArchBot` 维护，`PMBot` 提交需求变更）
  - 契约样本与机器可读副本：`contracts/`（`schema.json` 由契约文档生成，`--check-sync` 防漂移）
  - 契约离线校验脚本：`scripts/check-kline-contract.py`
  - 仓库协作规范：`AGENTS.md`
  - 核心领域术语词典：`GLOSSARY.md`
  - 架构与业务决策记录：`docs/adr/`
  - 历史否决范围台账：`.out-of-scope/`
- **一次性原型目录 `prototypes/`**：边界与目录结构由 `ArchBot` 定义；`prototypes/kline-bootstrap/` 仅在所关联 Issue（#7）范围内允许 `BackendBot` 写入，票结后冻结。原型不并入产品构建链，不得被产品目录引用。
- **原型工具脚本**：`scripts/build-kline-prototype.sh`、`scripts/measure-prototype.sh` 由 `ArchBot` 维护，`BackendBot` 可在对应 Issue 内使用但不改接口。
- **代理验证原型（#10）**：`prototypes/proxy-harness/`（受控测试端点、三种协议的测试代理、测试 CA、故障注入、矩阵 runner、canary 扫描）与 `prototypes/proxy-probe/`（Go 出站代理探测）仅允许 `BackendBot` 在 #10 范围内写入，票结即冻结，整目录可丢弃。
- **桌面样机可写窗口**：`prototypes/desktop-spike/` 在 #8 与 #10 内允许 `FrontendBot` 写入；#10 只补代理配置与探测入口，#10 关闭后冻结。
- **严格禁止任何 Bot 修改**：`.env`、`.env.local`、`.env.production`、生产部署密钥与 CI 安全策略文件。真实凭证文件不得读取、输出、提交或打包。
- **共享文件变更**：研发 Bot 发现契约、术语或架构决策需要变化时，暂停相关改动并上报 `@ArchBot`；不得在业务分支直接改写上述专属文件。

## 3. 标准开发、构建与测试命令

> 已有产品目录的验证命令如下。启动命令必须支持环境变量传入动态端口，不得硬编码占用默认端口。

### 前端命令（在交易桌面端目录执行）

- 安装依赖：`npm ci`
- 动态端口启动：暂未配置
- 代码检查（Lint）：暂未配置
- 类型检查（Typecheck）：`npm run typecheck`
- 构建（Build）：`npm run build`
- 单元测试与边界扫描：`npm test`

### 后端命令（在 K 线服务目录执行）

- 安装依赖：暂未配置
- 动态端口启动：暂未配置
- 数据库迁移（测试库）：暂未配置
- 数据库回滚验证：暂未配置
- 代码检查（Lint / 静态检查）：`go vet ./...`
- 单元测试与集成测试：`go test ./...`

### QA 端到端命令

- E2E 启动约定：暂未配置
- E2E 测试命令：暂未配置

### M0 一次性原型（`prototypes/kline-bootstrap`，不并入产品构建链）

- 构建（交叉编译 + SHA-256）：`./scripts/build-kline-prototype.sh`
- 单元测试（在原型目录执行）：`cd prototypes/kline-bootstrap && go test ./...`
- 配置校验：`./dist/kline-prototype-<os>-<arch> validate --config prototypes/kline-bootstrap/config.example.json`
- 资源测量：`./scripts/measure-prototype.sh dist/kline-prototype-<os>-<arch>`

### M0 一次性代理验证（`prototypes/proxy-harness`、`prototypes/proxy-probe`，不并入产品构建链）

- 启动受控测试面（代理与端点端口均由环境变量传入）：`cd prototypes/proxy-harness && ./run.sh`
- 构建 Go 出站探测：`cd prototypes/proxy-probe && go build ./...`
- 跑完整代理矩阵（输出到 `output/issue-10/`）：`cd prototypes/proxy-harness && ./run-matrix.sh`
- canary 零泄露扫描：`cd prototypes/proxy-harness && ./scan-canary.sh <path>...`

## 4. 端口与测试数据隔离约定

| 角色 | 前端端口规则 | 后端端口规则 | 测试数据库 |
| :--- | :--- | :--- | :--- |
| `FrontendBot` | 暂未配置 | 暂未配置 | 不适用，暂未配置 |
| `BackendBot` | 不适用 | 暂未配置 | 暂未配置 |
| `QABot` | 暂未配置 | 暂未配置 | 暂未配置 |

## 5. Git、Worktree、门禁标签与合并策略

- **默认主分支**：`main`。严禁直推与 force push，所有改动必须经 PR 合并。
- **Worktree 隔离路径**：统一建在仓库父目录下 `../wt-role-number`，例如 `../wt-fe-42`、`../wt-be-42`、`../wt-qa-42`、`../wt-arch-1`；严禁在主仓库目录直接切换分支。
- **分支命名规范**：
  - 常规开发：`feat/fe-issue-slug`、`feat/be-issue-slug`、`fix/fe-issue-slug`、`fix/be-issue-slug`
  - Hotfix 快车道：`fix/fe-hotfix-slug`、`fix/be-hotfix-slug`
  - 架构与文档：`docs/arch-issue`
- **Issue 入口门禁标签**：
  - `needs-info`：上下文或复现步骤缺失，严禁 `ArchBot` 与研发 Bot 接单
  - `ready-for-agent`：已通过 `PMBot` 分诊或 `ArchBot` 垂直切片拆单，允许接单；子任务需显式声明 `Blocked by #编号` 依赖
- **PR 返工熔断标签**：
  - `retry-1`：PR 首次被打回返工计数
  - `circuit-broken`：累计二次打回触发熔断，禁止继续返工与合并
- **PR 合并与发布策略**：采用 Squash and Merge；合并后由合并者手工删除远程分支；支持人类直发 `[HOTFIX]` 快车道。CI/CD 与 Staging/Production 部署暂未配置。
- **分支保护**：本仓库不配置 GitHub Branch Protection 或 Rulesets；禁止直推与 force push 是 Bot 行为纪律，不是 GitHub 技术门禁。
- **独立发版线**：Kline 0.1 至 1.0 与 Trade 0.1 至 1.0 分别发布；两端通过版本化行情 REST/WebSocket 契约协作。Trade 1.0 可使用验收通过的单 worker Kline 0.2，不以 Kline 1.0 多 worker 作为前置条件。

## 6. 代码、Bug 复现与数据安全规范

- **Bug 强复现纪律**：处理 Bug、QA 缺陷或 Hotfix 时，修改代码前必须先构造稳定跑红的最小复现信号；无法复现则贴 `needs-info` 停止修改。所有输出日志前必须脱敏 Token、Cookie 与密钥。
- 所有数据库结构变更必须附带可回滚的 Up/Down 迁移脚本，严禁编写隐式破坏性 SQL。
- 严禁在代码、测试快照或日志中硬编码 API Key、Token、密码或连接串。
- 核心业务逻辑与关键交互改动必须附带真实有效的自动化测试，严禁使用 `.skip` 或空断言敷衍。
- K 线服务不得接入交易桌面 UI、Harness 或 Cordis；交易桌面不得直接向 OKX 拉取策略 K 线，统一通过 K 线服务契约获取。
- 交易执行必须区分 OKX 实盘、OKX 虚拟盘和实盘行情沙盘；实盘托管默认关闭，重启或升级不得自动恢复实盘开仓权限。

## 7. 项目推荐专属 Skills（由 `ArchBot` 维护）

> 本项目遵循 `domain-modeling` 与 `to-tickets` 的治理工作流。新增项目专属 Skill 由 `ArchBot` 依据实际技术栈与运行约束维护。

- 前端专属：暂未配置。
- 后端/数据库专属：暂未配置。

## 8. 路由边界

- Issue #1 初始化了治理文档、根 README、领域词典、ADR 与 Non-Goals 台账。
- 派发给 `FrontendBot` 或 `BackendBot` 的子 Issue 必须带完整上下文、验收条件和阻塞关系，并在 `ready-for-agent` 后再派发。
- 任何将 Electron spike、AI 托管、Kline 多 worker 或数据库高可用写成已实现能力的描述都属于事实错误，应退回 `@ArchBot` 修正。

## 9. 派单唤醒与阶段检查点（防静默失败）

> 背景：2026-12-05 的 #8 派单发出后，接单 Bot 的会话已失效，消息进入队列但没有触发任何回合，两小时内没有报错、没有进度、也没有人发现。状态不能以「消息已发」为准，只认可核验的活动与落盘。

- **派单方必须验证唤醒**：`ArchBot`/`PMBot` 每次 handoff 后 5 分钟内，用 `orca bot chats --bot <Bot> --json` 确认 `lastActivityAt` 晚于发送时间，并确认远端分支已出现（`git ls-remote --heads origin`）。两者都不成立即视为未唤醒。
- **未唤醒的处置**：先重发一次（`question` 优先，便于拿到明确回答）；再 5 分钟仍无活动与分支，停止等待，标记 `[NEED HUMAN]` 并上报 owner，写明已发的消息 id 与两次核验时间。
- **首阶段必须落盘**：接单 Bot 的第一阶段必须在开工 10 分钟内完成三件事——建 worktree、推远端分支（空提交或脚手架首提交）、在对应 item 写一条状态。缺任一视为未开工，不得口头声称「在做」。
- **阶段检查点**：长任务按阶段（S1、S2…）执行，每个阶段结束写一条 item 注释或 handoff，内容含当前阶段、已完成、未完成、阻塞；连续一个阶段没有检查点即视为失联，按上一条处置。
- **状态只认硬证据**：`lastActivityAt`、远端分支/提交、PR 与 item 检查点；聊天里的「已收到」「在做」不作为进度。
- **中断恢复**：会话中断后从最后检查点继续；没有检查点的从第一阶段重来，并在恢复消息里写明实际进度，不得把重跑描述成继续。
