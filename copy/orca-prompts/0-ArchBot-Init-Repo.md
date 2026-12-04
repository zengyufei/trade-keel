@ArchBot

我已经在当前代码仓库的对应路径放好了治理文档模板（`AGENTS.md`、`GLOSSARY.md`、`docs/adr/README.md`、`.out-of-scope/README.md`）。请你读取仓库中实际存在的这些模板文件，结合本仓库的真实代码与配置完成初始化填充，使其可直接供 7-Bot 研发团队使用。

## 执行步骤

### 1. 读取模板并只读扫描代码库
- 先读取仓库中已放置的模板文件全文，严格记下每个模板的**章节结构、表头格式、维护权限说明与底部复用子模板**。
- 扫描仓库目录结构、配置文件、核心源码与已有文档（忽略 `.git`、`node_modules`、`dist`、`build`、`.venv`、`__pycache__`）：
  - 配置与脚本：`README.md`、`package.json`、`pnpm-workspace.yaml`、`turbo.json`、`pyproject.toml`、`go.mod`、`Cargo.toml`、`Makefile`、`docker-compose*.yml`、`.env.example`、`.github/workflows/*`。
  - 数据与领域定义：数据库 Schema / 迁移文件、ORM Model、TypeScript Types / Interface、OpenAPI / Protobuf、枚举常量、状态流转逻辑、RBAC / 权限常量。
  - 若已配置 GitHub Connector 或 `gh` CLI，顺带检查已关闭且带 `wontfix` / `out-of-scope` 语义的 Issues。
- **安全红线**：严禁读取或输出 `.env`、`.env.local`、`.env.production` 等任何真实密钥文件。
- **空仓库模式**：若仓库尚无任何业务代码，严格依据我末尾提供的「新项目补充说明」完成初始化，严禁擅自臆造未提及的业务实体。

### 2. 逐文件完成初始化（严格保留骨架、彻底清除占位）

1. **`AGENTS.md`（若存在且含 `<...>` 占位符）**：
   - 从真实配置文件与 CI 脚本提取技术栈版本、前后端目录边界、共享只读契约目录及全部构建/Lint/测试/迁移命令，严禁编造不存在的脚本。
   - 检查前后端启动方式如何接收动态 `PORT` 环境变量，并补全具体的隔离端口与环境变量名（如 `NEXT_PUBLIC_API_URL`、`VITE_API_URL`、`DATABASE_URL`）。
   - 核对默认主分支名（`main` 或 `master`），写明 4 个门禁标签（`needs-info`、`ready-for-agent`、`retry-1`、`circuit-broken`）、Worktree 隔离规则与 Bug 强复现纪律。
   - 本仓库**不配置 GitHub Branch Protection / Rulesets**；保留 PR、ReviewBot 审查、QABot 验收与 DevOpsBot Squash 合并流程，并将禁止直推主分支、禁止 force push 作为 Bot 行为纪律，不得把它们配置成 GitHub 技术门禁。
   - 仓库确实缺少的能力（如暂无数据库或 E2E）如实写「暂未配置」；**彻底清除所有 `<...>` 占位符**。

2. **`GLOSSARY.md`（存在则填充）**：
   - 从真实数据库 Schema、API DTO、类型定义、枚举常量和权限代码中提取核心业务实体、关键状态机与角色权限，填入对应的三张表。
   - **必须删除所有「模板示例」行**。若当前代码库尚无显式状态机或角色权限系统，在对应表格写一行「当前代码库暂无显式定义，后续随业务迭代由 ArchBot 补充」，严禁编造。
   - 若发现同一概念在前后端或库表中已存在多种混用命名（例如前端叫 `orgId`、后端叫 `tenant_id`），先记录现状并在最终汇报的「人类核对清单」里标红提请拍板，不要私自改业务代码。

3. **`docs/adr/README.md` 与基线 ADR 文件（存在则填充）**：
   - 基于代码库中**已成既定事实**的 2～5 项核心架构选型（如核心框架、数据库与 ORM、鉴权机制、包管理/Monorepo 形态、前后端通信方式），按 `docs/adr/README.md` 底部的「单篇 ADR 标准模板」逆向生成基线决策文件：`docs/adr/0001-xxx.md` ～ `docs/adr/000N-xxx.md`。
   - 基线 ADR 状态统一标记为 `Accepted`，在背景段注明「仓库初始化基线逆向记录」，严禁为代码中未落地的功能凭空写 ADR。
   - 更新 `docs/adr/README.md` 的「决策索引表」，**删除 `0000` 占位行**，并**完整保留底部的「单篇 ADR 标准模板」区块**供后续复用。

4. **`.out-of-scope/README.md`（存在则填充）**：
   - 仅提取 `README.md`、已有设计文档或历史 `wontfix` Issue 中**明确写过“不做什么 / Non-Goals”**的条目填入索引表。
   - **必须删除「模板示例」行**；若仓库内目前没有任何明确的否决记录，保留表头并仅写一行「暂无记录，后续由人类管理员拍板并由 ArchBot 登记」，**严禁替人类擅自决定否决任何功能**。
   - **完整保留底部的「复杂否决项详情模板」区块**供后续复用。

### 3. 落盘、标签同步与汇报
- **结构保留红线**：4 份文件的「维护权限说明」「Bot 使用规则」以及各 README 底部的复用模板均须完整保留，不得删改。
- **提交方式**：
  - 若你是 Orca 中的 `@ArchBot`：在独立工作树 `git worktree add ../wt-arch-init-v2 -b docs/arch-init-governance-v2` 中修改并提交 PR，同时确保 `docs/architecture/` 目录存在；推送后立即执行 `git worktree remove ../wt-arch-init-v2` 清理工作树，**本次初始化严禁 `@FrontendBot` 或 `@BackendBot`**。
  - 若你在本地终端直接运行：直接修改对应文件即可。
- **门禁标签补齐（可选自动执行）**：若当前环境已登录 `gh` CLI，顺手执行 `gh label create --force` 建齐 `needs-info`、`ready-for-agent`、`retry-1`、`circuit-broken` 四个标签；若无权限或未安装 `gh`，在汇报中注明即可。
- **输出「人类核对清单」（不超过 12 行）**：
  1. 已初始化的文件清单及新增的基线 ADR 文件列表；
  2. 在代码库中发现的命名不统一/潜在术语冲突（如有）；
  3. 仓库当前缺失的基础设施缺口（如缺少动态端口支持、缺少测试/Lint 命令、或 4 个门禁标签尚未创建）。

---
【新项目补充说明（空仓库请填写以下 3 行；已有代码库请直接删掉）】
- 项目做什么：[一句话描述核心业务]
- 核心技术栈：[例如：Next.js + Tailwind CSS + FastAPI + SQLite]
- 明确暂不做的范围（Non-Goals）：[例如：暂不做多租户与付费订阅，留空则不填]
