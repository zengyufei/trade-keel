#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Orca 7-Bot 研发工厂 — 仓库治理模板一键生成脚本
# 生成内容：
#   - AGENTS.md
#   - GLOSSARY.md
#   - docs/adr/README.md
#   - .out-of-scope/README.md
#   - docs/architecture/.gitkeep
#
# 用法：
#   bash init-orca-templates.sh [目标仓库路径] [--force] [--with-labels]
#
# 参数说明：
#   [目标仓库路径]  可选，默认为当前目录 (.)
#   --force         强制覆盖已存在的模板文件（默认跳过已存在文件）
#   --with-labels   顺带调用 gh CLI 在当前 GitHub 仓库创建 4 个门禁标签
# ==============================================================================

TARGET_DIR="."
FORCE=0
WITH_LABELS=0

for arg in "$@"; do
  case "$arg" in
    --force)       FORCE=1 ;;
    --with-labels) WITH_LABELS=1 ;;
    -h|--help)
      echo "用法: bash $0 [目标仓库路径] [--force] [--with-labels]"
      exit 0
      ;;
    -*)
      echo "未知参数: $arg"
      echo "用法: bash $0 [目标仓库路径] [--force] [--with-labels]"
      exit 1
      ;;
    *)
      TARGET_DIR="$arg"
      ;;
  esac
done

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "[ERROR] 目标目录不存在: $TARGET_DIR"
  exit 1
fi

if [[ -t 1 ]]; then
  C_GREEN=$'\033[0;32m'
  C_YELLOW=$'\033[0;33m'
  C_RED=$'\033[0;31m'
  C_CYAN=$'\033[0;36m'
  C_RESET=$'\033[0m'
else
  C_GREEN="" C_YELLOW="" C_RED="" C_CYAN="" C_RESET=""
fi

CREATED=0
OVERWRITTEN=0
SKIPPED=0

write_template() {
  local rel_path="$1"
  local full_path="${TARGET_DIR%/}/${rel_path}"
  local parent_dir
  parent_dir="$(dirname "$full_path")"

  if [[ -f "$full_path" && "$FORCE" -eq 0 ]]; then
    cat >/dev/null
    echo "  ${C_YELLOW}[SKIP]${C_RESET}      ${rel_path}（已存在，使用 --force 可覆盖）"
    SKIPPED=$((SKIPPED + 1))
    return 0
  fi

  mkdir -p "$parent_dir"
  if [[ -f "$full_path" ]]; then
    cat > "$full_path"
    echo "  ${C_CYAN}[OVERWRITE]${C_RESET} ${rel_path}"
    OVERWRITTEN=$((OVERWRITTEN + 1))
  else
    cat > "$full_path"
    echo "  ${C_GREEN}[CREATE]${C_RESET}    ${rel_path}"
    CREATED=$((CREATED + 1))
  fi
}

echo "${C_CYAN}==> 在目标仓库生成 Orca 7-Bot 治理模板: ${TARGET_DIR}${C_RESET}"

# ------------------------------------------------------------------------------
# 1. AGENTS.md
# ------------------------------------------------------------------------------
write_template "AGENTS.md" <<'EOF'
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
EOF

# ------------------------------------------------------------------------------
# 2. GLOSSARY.md
# ------------------------------------------------------------------------------
write_template "GLOSSARY.md" <<'EOF'
# GLOSSARY.md — 领域术语与命名词典

> **维护权限**：仅 `ArchBot` 可修改本文件（经独立 Worktree 提交）。`PMBot` 在 Issue Brief 中提议新术语；`FrontendBot`、`BackendBot`、`ReviewBot`、`QABot` 严格只读并遵守。

## Bot 使用规则
1. **统一语言**：前后端代码标识、API 路径、JSON 字段、数据库表/列与测试断言必须严格使用下表定义的「英文代码标识」，严禁自行发明近义词。
2. **冲突处理**：若 Issue 描述与本词典冲突，研发 Bot 必须暂停编码并在群组 `@ArchBot` 或 `@PMBot` 确认，严禁私自改名。

---

## 1. 核心业务实体与术语

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 示例：工作区 | `Workspace` / `workspace_id` | 团队协作与资源隔离的顶层逻辑容器 | ~~Organization~~ / ~~Tenant~~ / ~~Team~~ | 模板示例（首次维护时替换） |

---

## 2. 关键状态机与枚举值

> 明确枚举字面量与合法流转方向，防止前后端写死不同字符串。

| 所属实体 | 字段名 | 枚举值（代码字面量） | 业务含义与允许的下一状态 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 示例：任务单 | `status` | `draft` / `active` / `archived` | `draft -> active -> archived`（终态不可逆） | 模板示例（首次维护时替换） |

---

## 3. 角色与权限标识

| 角色名称 | 权限代码标识 | 核心权限边界 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- |
| 示例：管理员 | `role:admin` | 拥有成员管理与敏感配置修改权 | 模板示例（首次维护时替换） |
EOF

# ------------------------------------------------------------------------------
# 3. docs/adr/README.md
# ------------------------------------------------------------------------------
write_template "docs/adr/README.md" <<'EOF'
# docs/adr/ — 架构与关键决策记录（ADR）

> **维护权限**：仅 `ArchBot` 可新增或更新 ADR 文件。`PMBot` 分诊与 `FrontendBot`/`BackendBot` 编码前必须先查本目录，严禁推翻状态为 `Accepted` 的既有决策；如需推翻，必须新建更高编号的 ADR 并将旧文档标记为 `Superseded`。

## 命名与状态规范
- **文件命名**：`docs/adr/NNNN-short-kebab-title.md`（四位递增编号，如 `0001-use-sqlite-for-local-store.md`）。
- **状态枚举**：
  - `Proposed`：提案中（待确认）
  - `Accepted`：已生效（全员必须遵守）
  - `Deprecated`：已废弃（不再适用）
  - `Superseded by ADR-XXXX`：已被新决策取代

---

## 决策索引表

| 编号 | 标题 | 状态 | 生效日期 | 关联 Issue | 替代关系 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0000` | （暂无记录，首条决策请从 `0001` 开始） | — | — | — | — |

---

## 单篇 ADR 标准模板（供 `ArchBot` 新建时复制）

```markdown
# ADR-NNNN: [决策简短标题]

- **状态**：Accepted
- **日期**：YYYY-MM-DD
- **决策者**：人类管理员 / ArchBot
- **关联 Issue**：#编号

## 1. 背景与问题（Context）
[简述触发本次决策的业务或技术约束，不写空话。]

## 2. 关键权衡因素（Decision Drivers）
- [因素 1，例如：本地优先零外部依赖]
- [因素 2，例如：必须支持可回滚迁移]

## 3. 备选方案（Considered Options）
1. **方案 A**：[一句话描述]
2. **方案 B**：[一句话描述]

## 4. 最终决策（Decision Outcome）
采用 **[方案 A]**，核心理由：[直接给出决定性原因]。

## 5. 影响与代价（Consequences）
- **正向收益**：[带来的确定性好处]
- **已知代价 / 约束**：[研发与 QA 必须注意的限制或妥协]

## 6. 重新评估触发条件（Revisit Trigger）
[写明什么量化条件出现时才允许推翻本决策，例如：单库数据量超过 100 万行或需要多端实时协同。]
```
EOF

# ------------------------------------------------------------------------------
# 4. .out-of-scope/README.md
# ------------------------------------------------------------------------------
write_template ".out-of-scope/README.md" <<'EOF'
# .out-of-scope/ — 历史否决范围与非目标（Non-Goals）台账

> **维护权限**：仅 `ArchBot` 可修改本目录。`PMBot` 在执行 `triage` 第 1 步时**必须先扫描本文件**；若新 Issue 命中已否决项且未满足「重启条件」，直接引用本台账编号回复关闭或向人类二次确认，严禁流入研发。

## 记录方式
- **常规否决项**：直接追加到下方「已否决范围索引表」中。
- **复杂争议否决项**：可在 `.out-of-scope/` 下另建详情文件 `YYYY-MM-DD-short-slug.md`，并在索引表中链接。

---

## 已否决范围索引表

| 编号 | 否决事项 | 类别 | 否决原因（一句话） | 允许重启的条件 | 否决日期 | 关联 Issue / 详情 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `OOS-001` | 示例：支持多租户 SaaS 计费 | 商业范围 | 当前仅面向单机本地优先场景，维护成本过高 | 正式启动云端托管版本规划时 | YYYY-MM-DD | 模板示例（首次维护时替换） |

---

## 复杂否决项详情模板（可选，用于 `.out-of-scope/YYYY-MM-DD-slug.md`）

```markdown
# OOS-NNN: [被否决的功能或需求标题]

- **否决日期**：YYYY-MM-DD
- **拍板人**：人类管理员
- **关联 Issue**：#编号

## 原始诉求
[用 2-3 句话概括当时想做什么。]

## 否决理由
- [核心原因 1]
- [核心原因 2]

## 替代方案（如有）
[目前建议用户或开发者如何绕过/处理。]

## 重新评估条件（Re-open Criteria）
[只有满足该条件时，`PMBot` 才允许重新受理同类 Issue。]
```
EOF

# ------------------------------------------------------------------------------
# 5. docs/architecture/.gitkeep
# ------------------------------------------------------------------------------
ARCH_DIR="${TARGET_DIR%/}/docs/architecture"
if [[ ! -d "$ARCH_DIR" ]] || [[ -z "$(ls -A "$ARCH_DIR" 2>/dev/null)" ]]; then
  mkdir -p "$ARCH_DIR"
  if [[ ! -f "${ARCH_DIR}/.gitkeep" ]]; then
    : > "${ARCH_DIR}/.gitkeep"
    echo "  ${C_GREEN}[CREATE]${C_RESET}    docs/architecture/.gitkeep"
    CREATED=$((CREATED + 1))
  else
    echo "  ${C_YELLOW}[SKIP]${C_RESET}      docs/architecture/.gitkeep（已存在）"
    SKIPPED=$((SKIPPED + 1))
  fi
else
  echo "  ${C_YELLOW}[SKIP]${C_RESET}      docs/architecture/（目录已存在且非空）"
fi

# ------------------------------------------------------------------------------
# 6. 可选：使用 gh CLI 建齐 4 个 GitHub 门禁标签
# ------------------------------------------------------------------------------
if [[ "$WITH_LABELS" -eq 1 ]]; then
  echo ""
  echo "${C_CYAN}==> 创建 GitHub 门禁标签（needs-info / ready-for-agent / retry-1 / circuit-broken）...${C_RESET}"
  if ! command -v gh >/dev/null 2>&1; then
    echo "  ${C_RED}[ERROR] 未检测到 gh CLI，跳过标签创建。${C_RESET}"
    exit 1
  fi

  (
    cd "$TARGET_DIR"
    gh label create "needs-info"      --color "D93F0B" --description "上下文或复现步骤缺失，等待提单人补充" --force
    gh label create "ready-for-agent" --color "0E8A16" --description "已通过分诊核实，允许 ArchBot 与研发 Bot 接单" --force
    gh label create "retry-1"         --color "FBCA04" --description "PR 首次被打回返工计数" --force
    gh label create "circuit-broken"  --color "B60205" --description "累计二次打回触发熔断，禁止合并与继续返工" --force
  )
  echo "  ${C_GREEN}[OK]${C_RESET} 4 个门禁标签已同步完成"
fi

echo ""
echo "======================================================================"
echo "模板生成汇总：新建 ${CREATED} | 覆盖 ${OVERWRITTEN} | 跳过 ${SKIPPED}"
echo "======================================================================"
echo "下一步：放入提单表单并提交推送到 main，最后将初始化提示词交给 @ArchBot。"
