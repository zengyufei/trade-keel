#!/usr/bin/env bash
# #28 取证重跑脚本：跑 typecheck / build / test，把输出落到 output/issue-28/logs/。
#
# 用法（从仓库根目录执行）：
#   bash output/issue-28/tools/run-evidence.sh
#
# 全部为本地命令，不访问网络、不读任何凭证文件、不发起任何交易请求。

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
log_dir="${repo_root}/output/issue-28/logs"
desktop_dir="${repo_root}/apps/desktop"

mkdir -p "${log_dir}"

cd "${repo_root}"
echo "=== 环境 ===" | tee "${log_dir}/environment.txt"
{
  echo "date_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "node: $(node --version)"
  echo "npm: $(npm --version)"
  echo "python3: $(python3 --version 2>&1)"
  echo "git_head: $(git rev-parse HEAD)"
} | tee -a "${log_dir}/environment.txt"

echo "=== 独立预期值生成器 ===" | tee "${log_dir}/expected-values.log"
python3 output/issue-28/tools/expected_values.py 2>&1 | tee -a "${log_dir}/expected-values.log"

cd "${desktop_dir}"
echo "=== npm run typecheck ===" | tee "${log_dir}/typecheck.log"
npm run typecheck 2>&1 | tee -a "${log_dir}/typecheck.log"

echo "=== npm run build ===" | tee "${log_dir}/build.log"
npm run clean 2>&1 | tee -a "${log_dir}/build.log"
npm run build 2>&1 | tee -a "${log_dir}/build.log"

echo "=== npm test ===" | tee "${log_dir}/test.log"
npm test 2>&1 | tee -a "${log_dir}/test.log"

echo "=== 完成：日志在 ${log_dir} ==="
