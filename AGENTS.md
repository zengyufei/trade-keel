# AGENTS.md — 仓库研发与多智能体协作规范

> 本文件是 `PMBot`、`ArchBot`、`FrontendBot`、`BackendBot`、`ReviewBot`、`QABot`、`DevOpsBot` 在本仓库工作的最高项目级规范。执行任何任务前必须先阅读本文件。

## 1. 项目概览与技术栈
- **项目名称**：<例如：my-app>
- **项目简介**：<例如：一句话说明核心业务>
- **前端技术栈**：<例如：Next.js 15 / React 19 / TypeScript / Tailwind CSS / Vitest>
- **后端技术栈**：<例如：Node.js / Fastify / Python FastAPI / Prisma / PostgreSQL>
- **包管理器与运行时**：<例如：Node.js >= 22, pnpm >= 9 / Python 3.12 + uv>

## 2. 目录边界与文件所有权（防并行冲突）
- **前端可写目录**：`<例如：apps/web/ 或 frontend/>`（仅 `FrontendBot` 可修改）
- **后端可写目录**：`<例如：apps/api/ 或 backend/>`（仅 `BackendBot` 可修改）
- **`ArchBot` 专属维护目录与文件（其余 Bot 只读）**：
  - 共享接口契约目录：`<例如：packages/contracts/ 或 docs/openapi/>`（研发发现契约问题必须上报 `@ArchBot`）
  - 仓库协作规范：`AGENTS.md`
  - 核心领域术语词典：`GLOSSARY.md`
  - 架构与业务决策记录：`docs/adr/`
  - 技术设计文档：`docs/architecture/`
  - 历史否决范围台账：`.out-of-scope/`
- **严格禁止任何 Bot 修改**：`.env`、`.env.local`、`.env.production`、生产部署密钥与 CI 安全策略文件

## 3. 标准开发、构建与测试命令
> 所有启动命令必须支持通过环境变量传入动态端口，禁止硬编码占用默认端口。

### 前端命令（在前端目录执行）
- 安装依赖：`<例如：pnpm install --frozen-lockfile>`
- 动态端口启动：`PORT=${PORT:-3100} <例如：pnpm --filter web dev --port ${PORT:-3100}>`
- 代码检查（Lint）：`<例如：pnpm --filter web lint>`
- 类型检查（Typecheck）：`<例如：pnpm --filter web typecheck>`
- 构建（Build）：`<例如：pnpm --filter web build>`
- 单元测试：`<例如：pnpm --filter web test>`

### 后端命令（在后端目录执行）
- 安装依赖：`<例如：pnpm install --frozen-lockfile 或 uv sync>`
- 动态端口启动：`PORT=${PORT:-5100} <例如：pnpm --filter api dev>`
- 数据库迁移（测试库）：`<例如：pnpm --filter api db:migrate:test>`
- 数据库回滚验证：`<例如：pnpm --filter api db:rollback:test>`
- 代码检查（Lint / 静态检查）：`<例如：pnpm --filter api lint>`
- 单元测试与集成测试：`<例如：pnpm --filter api test>`

### QA 端到端命令
- E2E 启动约定：前端使用 `PORT=4100+<PR编号>`，后端使用 `PORT=6100+<PR编号>`，前端通过 `<例如：NEXT_PUBLIC_API_URL=http://127.0.0.1:<后端QA端口>>` 指向 QA 后端。
- E2E 测试命令：`<例如：pnpm test:e2e 或使用 playwright-cli 实测>`

## 4. 端口与测试数据隔离约定
| 角色 | 前端端口规则 | 后端端口规则 | 测试数据库 |
| :--- | :--- | :--- | :--- |
| `FrontendBot` | `3100 + <Issue编号>`（Hotfix：`3199`） | Mock 或只读联调地址 | 不直连数据库 |
| `BackendBot` | — | `5100 + <Issue编号>`（Hotfix：`5199`） | 独立本地测试库（如 `app_test_be_<编号>`） |
| `QABot` | `4100 + <PR编号>` | `6100 + <PR编号>` | 独立 QA 测试库（测完清空） |

## 5. Git、Worktree、门禁标签与合并策略
- **默认主分支**：`<例如：main>`（严禁直推与 force push，所有改动必须经 PR 合并）
- **Worktree 隔离路径**：统一建在仓库父目录下 `../wt-<role>-<编号>`（如 `../wt-fe-42`、`../wt-be-42`、`../wt-qa-42`），严禁在主仓库目录直接 `git checkout`
- **分支命名规范**：
  - 常规开发：`feat/fe-<issue>-<slug>`、`feat/be-<issue>-<slug>`、`fix/fe-<issue>-<slug>`、`fix/be-<issue>-<slug>`
  - Hotfix 快车道：`fix/fe-hotfix-<slug>`、`fix/be-hotfix-<slug>`
  - 架构与文档：`docs/arch-<issue>`
- **Issue 入口门禁标签**：
  - `needs-info`：上下文或复现步骤缺失，严禁 `ArchBot` 与研发 Bot 接单
  - `ready-for-agent`：已通过 `PMBot` 分诊或 `ArchBot` 垂直切片拆单，允许接单（子任务需显式声明 `Blocked by #编号` 依赖）
- **PR 返工熔断标签**：
  - `retry-1`：PR 首次被打回返工计数
  - `circuit-broken`：累计二次打回触发熔断，禁止继续返工与合并
- **PR 合并与发布策略**：`Squash and Merge`，合并后自动删除远程分支；支持人类直发 `[HOTFIX]` 快车道；合并主分支后可自动部署 Staging，Production 必须经人工确认后再打 Tag 发布

## 6. 代码、Bug 复现与数据安全规范
- **Bug 强复现纪律**：处理 Bug / QA 缺陷 / Hotfix 时，修改代码前必须先构造稳定跑红的最小复现信号；无法复现则贴 `needs-info` 停止修改，所有输出日志前必须脱敏 Token、Cookie 与密钥。
- 所有数据库结构变更必须附带可回滚的 Up/Down 迁移脚本，严禁编写隐式破坏性 SQL。
- 严禁在代码、测试快照或日志中硬编码 API Key、Token、密码或连接串。
- 核心业务逻辑与关键交互改动必须附带真实有效的自动化测试，严禁使用 `.skip` 或空断言敷衍。

## 7. 项目推荐专属 Skills（由 `ArchBot` 维护）
> 基于团队已全局预装的 25 个基础 7-Bot 通用 Skills，本项目针对自身技术栈额外推荐以下领域 Skills（如有需要请预先全局安装）：

- 前端专属：`<例如：vercel-react-best-practices（npx -y skills add vercel-labs/agent-skills --skill vercel-react-best-practices -g -y）>`
- 后端/数据库专属：`<例如：supabase-postgres-best-practices（npx -y skills add supabase/agent-skills --skill supabase-postgres-best-practices -g -y）>`
