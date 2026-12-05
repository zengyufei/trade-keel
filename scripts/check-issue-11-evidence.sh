#!/usr/bin/env bash
# Offline checks for Issue #11 evidence: required artifacts, release hashes,
# redaction placeholders, and consistency of the six REQ-G-06 acceptance sections.
# Usage: ./scripts/check-issue-11-evidence.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
evidence="$root/output/issue-11"
status=0

require_file() {
	if [[ ! -s "$evidence/$1" ]]; then
		echo "FAIL: missing or empty evidence/$1" >&2
		status=1
	fi
}

require_file README.md
require_file raw/env-go-retest.txt
require_file raw/build.txt
require_file raw/provenance.txt
require_file raw/go-version-m-darwin.txt
require_file raw/go-version-m-linux.txt
require_file raw/measure-darwin-arm64.txt
require_file raw/go-validate.txt
require_file raw/go-unit-tests.txt
require_file raw/issue-8-evidence/SHA256SUMS.txt

if ! grep -q 'ProductVersion:.*27\.0\.1' "$evidence/raw/env-go-retest.txt"; then
	echo "FAIL: sw_vers ProductVersion not captured" >&2
	status=1
fi

for pair in \
	'd42e90f5ad09dec69a96539c91fea85b4603af6a|raw/provenance.txt' \
	'64fe6bc9ac588214c778b8719a746d7ffa0cbffd933bb14194c33c2f7f3312d5|raw/measure-darwin-arm64.txt'; do
	sha="${pair%%|*}"
	file="${pair#*|}"
	if ! grep -q "$sha" "$evidence/$file"; then
		echo "FAIL: release SHA-256 missing in evidence/$file" >&2
		status=1
	fi
done

if ! grep -q 'PASS: tag and 2 artifact(s) match' "$evidence/raw/provenance.txt"; then
	echo "FAIL: release provenance not passing" >&2
	status=1
fi

for section in '## 1. 运行与验证命令' '## 2. 配置迁移说明' '## 3. 演示步骤' \
	'## 4. 测试摘要' '## 5. 已知问题' '## 6. 本版不做清单'; do
	if ! grep -Fq "$section" "$evidence/README.md"; then
		echo "FAIL: REQ-G-06 section missing: $section" >&2
		status=1
	fi
done

if rg -n -i '(api[_-]?key|secret[_-]?key|bearer |password=|token=|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?:\/\/[^<])' \
	"$evidence/README.md" "$evidence/raw" "$root/docs/architecture/target-os-cpu-resource-baseline.md" 2>/dev/null; then
	echo "FAIL: possible credential-like string in Issue #11 evidence" >&2
	status=1
fi

if [[ "$status" -eq 0 ]]; then
	echo "PASS: Issue #11 evidence checks"
fi
exit "$status"
