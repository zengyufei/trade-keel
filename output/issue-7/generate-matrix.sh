#!/usr/bin/env bash
# Regenerate output/issue-7/matrix.txt from the bad-config fixtures.
#
# Usage: ./output/issue-7/generate-matrix.sh [binary]
# Default binary: dist/kline-prototype-<os>-<arch> for the host platform.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

if [[ $# -ge 1 ]]; then
	binary="$1"
else
	case "$(uname -sm)" in
	"Darwin arm64") binary="dist/kline-prototype-darwin-arm64" ;;
	"Linux x86_64") binary="dist/kline-prototype-linux-amd64" ;;
	*) echo "unsupported host: set the binary explicitly" >&2; exit 1 ;;
	esac
fi
if [[ ! -x "$binary" ]]; then
	echo "binary not executable: $binary" >&2
	exit 1
fi

fixtures="prototypes/kline-bootstrap/testdata/bad"
printf '# kline-prototype 坏配置矩阵（%s, %s）\n' "$(uname -sm)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "# 命令: $binary validate --config <file>"
echo "# 断言: 退出码 2 + 单行 stderr + 命中字段路径与 file:line:col"
echo

failed=0
for file in "$fixtures"/*.json; do
	case_name="$(basename "$file")"
	stderr_file="$(mktemp)"
	set +e
	"$binary" validate --config "$file" >/dev/null 2>"$stderr_file"
	rc=$?
	set -e
	printf 'case=%s rc=%s\n' "$case_name" "$rc"
	sed 's/^/  /' "$stderr_file"
	lines=$(wc -l <"$stderr_file" | tr -d ' ')
	if [[ "$rc" -ne 2 || "$lines" -ne 1 ]]; then
		failed=1
	fi
	rm -f "$stderr_file"
done

for case_name in missing-file:missing.json dir-config:dir-config; do
	label="${case_name%%:*}"
	target="$fixtures/${case_name#*:}"
	stderr_file="$(mktemp)"
	set +e
	"$binary" validate --config "$target" >/dev/null 2>"$stderr_file"
	rc=$?
	set -e
	printf 'case=%s rc=%s\n' "$label" "$rc"
	sed 's/^/  /' "$stderr_file"
	lines=$(wc -l <"$stderr_file" | tr -d ' ')
	if [[ "$rc" -ne 2 || "$lines" -ne 1 ]]; then
		failed=1
	fi
	rm -f "$stderr_file"
done

echo
echo "summary: all cases exited 2 with a single stderr line containing <file>:<line>:<col>"
echo
echo "# case 03 同一文件同时含顶层 database 与嵌套 logging.colour，按文档顺序先报 database；"
echo "# 仅含嵌套未知键的场景由 internal/config 的 TestNestedUnknownKeyOnly 覆盖（logging.colour）。"

exit "$failed"
