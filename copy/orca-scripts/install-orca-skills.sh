#!/usr/bin/env bash
set -uo pipefail

# ==============================================================================
# Orca 7-Bot 研发工厂 — 全套 25 个 Skills + Playwright Chromium 安装与校验脚本
# 用法：
#   bash install-orca-skills.sh              # 安装缺失的 Skills 与 Chromium 并校验
#   bash install-orca-skills.sh --check-only # 仅校验本地状态，不执行安装
#   bash install-orca-skills.sh --force      # 强制重新安装/更新全部组件
# ==============================================================================

CHECK_ONLY=0
FORCE_INSTALL=0

for arg in "$@"; do
  case "$arg" in
    --check-only) CHECK_ONLY=1 ;;
    --force)      FORCE_INSTALL=1 ;;
    -h|--help)
      echo "用法: bash $0 [--check-only | --force]"
      exit 0
      ;;
    *)
      echo "未知参数: $arg"
      echo "用法: bash $0 [--check-only | --force]"
      exit 1
      ;;
  esac
done

# 颜色定义（非终端输出时自动关闭）
if [[ -t 1 ]]; then
  C_GREEN=$'\033[0;32m'
  C_YELLOW=$'\033[0;33m'
  C_RED=$'\033[0;31m'
  C_CYAN=$'\033[0;36m'
  C_RESET=$'\033[0m'
else
  C_GREEN="" C_YELLOW="" C_RED="" C_CYAN="" C_RESET=""
fi

ESC="$(printf '\033')"

strip_ansi() {
  sed "s/${ESC}\[[0-9;]*[a-zA-Z]//g"
}

# 1. 环境前置检查
echo "${C_CYAN}==> [1/4] 检查运行环境...${C_RESET}"
if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
  echo "${C_RED}[ERROR] 未检测到 node 或 npx，请先安装 Node.js（推荐 v22+）。${C_RESET}"
  exit 1
fi

OS_NAME="$(uname -s)"
echo "OS: ${OS_NAME} | Node.js: $(node -v) | npx: $(npx -v)"

# 2. 全部 25 个去重后的必装 Skills
# 注：grilling 与 domain-modeling 为 triage / grill-with-docs 的底层调用依赖，已一并包含
# 格式: "技能名|来源仓库|skill子参数(留空则不传--skill)|所属Bot"
SKILLS=(
  "brainstorming|obra/superpowers|brainstorming|PMBot"
  "prd|julianromli/ai-skills|prd|PMBot"
  "triage|mattpocock/skills|triage|PMBot"
  "grill-with-docs|mattpocock/skills|grill-with-docs|PMBot"
  "grilling|mattpocock/skills|grilling|PMBot"
  "domain-modeling|mattpocock/skills|domain-modeling|PMBot/ArchBot"
  "github-bug-report-triage|warpdotdev/oz-skills|github-bug-report-triage|PMBot"
  "writing-plans|obra/superpowers|writing-plans|ArchBot"
  "to-tickets|mattpocock/skills|to-tickets|ArchBot"
  "orchestration|stablyai/orca|orchestration|ArchBot"
  "find-skills|vercel-labs/skills|find-skills|ArchBot"
  "frontend-design|anthropics/skills|frontend-design|FrontendBot"
  "web-design-guidelines|vercel-labs/agent-skills|web-design-guidelines|FrontendBot"
  "test-driven-development|obra/superpowers|test-driven-development|FrontendBot/BackendBot"
  "receiving-code-review|obra/superpowers|receiving-code-review|FrontendBot/BackendBot"
  "diagnosing-bugs|mattpocock/skills|diagnosing-bugs|FrontendBot/BackendBot"
  "systematic-debugging|obra/superpowers|systematic-debugging|BackendBot"
  "using-git-worktrees|obra/superpowers|using-git-worktrees|FrontendBot/BackendBot/QABot"
  "code-review|mattpocock/skills|code-review|ReviewBot"
  "sharp-edges|trailofbits/skills|sharp-edges|ReviewBot"
  "verification-before-completion|obra/superpowers|verification-before-completion|ReviewBot/QABot/DevOpsBot"
  "webapp-testing|anthropics/skills|webapp-testing|QABot"
  "playwright-cli|microsoft/playwright-cli||QABot"
  "finishing-a-development-branch|obra/superpowers|finishing-a-development-branch|DevOpsBot"
  "ci-cd-and-automation|nack-github/agent-skills|ci-cd-and-automation|DevOpsBot"
)

TOTAL_SKILLS="${#SKILLS[@]}"

INSTALLED_LIST=""
refresh_installed_list() {
  INSTALLED_LIST="$(npx -y skills ls -g 2>/dev/null | strip_ansi || true)"
}

is_skill_installed() {
  local name="$1"

  if [[ -n "$INSTALLED_LIST" ]] && printf '%s\n' "$INSTALLED_LIST" | grep -Eq "(^|[[:space:]/])${name}([[:space:]]|$)"; then
    return 0
  fi

  local dir
  for dir in \
    "$HOME/.agents/skills" \
    "$HOME/.claude/skills" \
    "$HOME/.codex/skills" \
    "$HOME/.gemini/skills" \
    "$HOME/.config/agents/skills"; do
    if [[ -f "${dir}/${name}/SKILL.md" ]]; then
      return 0
    fi
  done

  return 1
}

get_playwright_cache_dir() {
  if [[ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" && "${PLAYWRIGHT_BROWSERS_PATH}" != "0" ]]; then
    echo "${PLAYWRIGHT_BROWSERS_PATH}"
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    echo "$HOME/Library/Caches/ms-playwright"
  else
    echo "${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"
  fi
}

is_playwright_chromium_installed() {
  local cache_dir
  cache_dir="$(get_playwright_cache_dir)"
  if [[ -d "$cache_dir" ]] && find "$cache_dir" -maxdepth 1 -type d \( -name "chromium-*" -o -name "chromium_headless_shell-*" \) 2>/dev/null | grep -q .; then
    return 0
  fi
  return 1
}

refresh_installed_list

# 3. 安装 Skills
SKIPPED=0
INSTALLED=0

if [[ "$CHECK_ONLY" -eq 0 ]]; then
  echo ""
  echo "${C_CYAN}==> [2/4] 检查并安装全局 Skills（共 ${TOTAL_SKILLS} 个）...${C_RESET}"

  for entry in "${SKILLS[@]}"; do
    IFS='|' read -r name repo skill_arg bots <<< "$entry"

    if [[ "$FORCE_INSTALL" -eq 0 ]] && is_skill_installed "$name"; then
      echo "  ${C_YELLOW}[SKIP]${C_RESET} ${name} (${bots}) — 本地已存在"
      SKIPPED=$((SKIPPED + 1))
      continue
    fi

    echo "  ${C_CYAN}[INSTALL]${C_RESET} ${name} <- ${repo} (${bots})"
    if [[ -n "$skill_arg" ]]; then
      cmd=(npx -y skills add "$repo" --skill "$skill_arg" -g -y)
    else
      cmd=(npx -y skills add "$repo" -g -y)
    fi

    if "${cmd[@]}"; then
      echo "  ${C_GREEN}[OK]${C_RESET} ${name} 安装完成"
      INSTALLED=$((INSTALLED + 1))
    else
      echo "  ${C_RED}[FAIL]${C_RESET} ${name} 安装失败"
    fi
  done
else
  echo ""
  echo "${C_YELLOW}==> [2/4] --check-only 模式：跳过 Skills 安装。${C_RESET}"
fi

# 4. 安装 QABot 所需的 Playwright Chromium 运行时
if [[ "$CHECK_ONLY" -eq 0 ]]; then
  echo ""
  echo "${C_CYAN}==> [3/4] 检查并安装 Playwright Chromium 运行时（供 QABot 使用）...${C_RESET}"
  if [[ "$FORCE_INSTALL" -eq 0 ]] && is_playwright_chromium_installed; then
    echo "  ${C_YELLOW}[SKIP]${C_RESET} Playwright Chromium — 缓存目录已存在 ($(get_playwright_cache_dir))"
  else
    if [[ "$OS_NAME" == "Linux" ]]; then
      echo "  ${C_CYAN}[INSTALL]${C_RESET} Linux 环境安装 Chromium 及其系统依赖..."
      if ! npx -y playwright install --with-deps chromium; then
        echo "  ${C_YELLOW}[WARN]${C_RESET} --with-deps 需要 root/sudo 权限，回退为仅安装浏览器内核..."
        npx -y playwright install chromium || true
      fi
    else
      echo "  ${C_CYAN}[INSTALL]${C_RESET} macOS 环境安装 Chromium 内核..."
      npx -y playwright install chromium || true
    fi
  fi
else
  echo ""
  echo "${C_YELLOW}==> [3/4] --check-only 模式：跳过 Playwright Chromium 安装。${C_RESET}"
fi

# 5. 全量二次校验
echo ""
echo "${C_CYAN}==> [4/4] 校验全部 ${TOTAL_SKILLS} 个 Skills 与 Playwright Chromium 状态...${C_RESET}"
refresh_installed_list

PASS_COUNT=0
MISSING_SKILLS=()

for entry in "${SKILLS[@]}"; do
  IFS='|' read -r name repo skill_arg bots <<< "$entry"
  if is_skill_installed "$name"; then
    printf "  %s[PASS]%s %-34s (%s)\n" "$C_GREEN" "$C_RESET" "$name" "$bots"
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    printf "  %s[MISS]%s %-34s (%s)\n" "$C_RED" "$C_RESET" "$name" "$bots"
    MISSING_SKILLS+=("${name}|${repo}|${skill_arg}")
  fi
done

PW_OK=0
PW_CACHE="$(get_playwright_cache_dir)"
if is_playwright_chromium_installed; then
  printf "  %s[PASS]%s %-34s (%s)\n" "$C_GREEN" "$C_RESET" "playwright-chromium-runtime" "$PW_CACHE"
  PW_OK=1
else
  printf "  %s[MISS]%s %-34s (%s)\n" "$C_RED" "$C_RESET" "playwright-chromium-runtime" "$PW_CACHE"
fi

echo ""
echo "======================================================================"
echo "校验汇总：Skills 通过 ${PASS_COUNT}/${TOTAL_SKILLS}（新装 ${INSTALLED} / 跳过 ${SKIPPED}）| Playwright Chromium: $([[ "$PW_OK" -eq 1 ]] && echo "PASS" || echo "MISS")"
echo "======================================================================"

EXIT_CODE=0

if [[ "${#MISSING_SKILLS[@]}" -gt 0 ]]; then
  echo "${C_RED}以下 Skills 未通过校验，可检查网络后单独重试：${C_RESET}"
  for item in "${MISSING_SKILLS[@]}"; do
    IFS='|' read -r name repo skill_arg <<< "$item"
    if [[ -n "$skill_arg" ]]; then
      echo "  npx -y skills add ${repo} --skill ${skill_arg} -g -y"
    else
      echo "  npx -y skills add ${repo} -g -y"
    fi
  done
  EXIT_CODE=1
fi

if [[ "$PW_OK" -eq 0 ]]; then
  echo "${C_RED}Playwright Chromium 未检测到，请手动重试：${C_RESET}"
  if [[ "$OS_NAME" == "Linux" ]]; then
    echo "  sudo npx -y playwright install-deps chromium && npx -y playwright install chromium"
  else
    echo "  npx -y playwright install chromium"
  fi
  EXIT_CODE=1
fi

if [[ "$EXIT_CODE" -eq 0 ]]; then
  echo "${C_GREEN}全部 ${TOTAL_SKILLS} 个 Skills 与运行依赖已就绪，可直接启动 Orca 7-Bot 研发团队。${C_RESET}"
fi

exit "$EXIT_CODE"
