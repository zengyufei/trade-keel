# M0 kline-bootstrap 原型验证摘要（Issue #7）

## 2026-12-05 follow-up（Issue #103）

旧 tag `eec845a9` 与附件 `vcs.revision` 不一致；`#104` 合并后已把
`prototype-m0-02` 重指到 `d42e90f5ad09dec69a96539c91fea85b4603af6a`，并从该 commit
的干净 worktree（`git status --porcelain` 为空）重建。两个二进制现在均为
`vcs.revision=d42e90f5ad09dec69a96539c91fea85b4603af6a`、`vcs.modified=false`，
证据见 `output/issue-103/build.txt`；复验用 `scripts/check-release-provenance.sh`。
旧附件已删除，release 中只保留新产物。

- 分支：`feat/be-7-kline-prototype`
- 原型目录：`prototypes/kline-bootstrap/`（独立 `go.mod`，仅标准库）
- 构建：`./scripts/build-kline-prototype.sh`，详见 `build.txt`
- 测量：`./scripts/measure-prototype.sh dist/kline-prototype-darwin-arm64`，详见 `rss-darwin-arm64.txt`
- 单元测试：`go test -count=1 ./...`，详见 `unit-tests.txt`

## 平台结论表

| 平台 | 是否在目标机实跑 | 结论 | 证据 |
| :--- | :--- | :--- | :--- |
| macOS arm64 (Darwin 25.x, Apple M3) | 是（本验证机） | validate 通过、run 打印 ready 并以 SIGTERM 优雅退出 0；exec→ready 393ms；RSS 采样 2528KB 稳定 | `env-darwin-arm64.txt`、`validate-ok.txt`、`run-ready.txt`、`rss-darwin-arm64.txt` |
| Linux x86_64 | **否**（本票期内无真实 Linux 机器） | **未验证**；仅在 `--platform linux/amd64` 的 debian:stable-slim 容器内做过冒烟（补充证据，不替代目标机结论） | `env-linux-amd64.txt` |

## 坏配置矩阵（全部退出码 2，单行 stderr，含 `file:line:col` 与字段路径）

| # | 用例文件 | 期望命中 | 实测 |
| :--- | :--- | :--- | :--- |
| 1 | `01-missing-environment.json` | `service.environment` 缺失 | `3:12: service.environment: is required` |
| 2 | `02-wrong-types.json` | `version` 类型错（另有 timeout 字符串） | `2:14: version: must be an integer` |
| 3 | `03-unknown-keys.json` | 未知键 `database`（同文件另有 `logging.colour`） | `13:3: database: unknown field` |
| 4 | `04-invalid-enums.json` | `service.environment: prod2`（另有 `logging.level: trace`） | `5:20: service.environment: must be one of dev, staging, prod` |
| 5 | `05a-timeout-zero.json` / `05b-timeout-301.json` | `shutdown_timeout_seconds` 0 与 301 | `11:29: must be between 1 and 300`（两例相同） |
| 6 | `06-empty.json` | 空文件 | `1:1: empty config file` |
| 7 | `07-syntax-missing-comma.json` | 第 3 行缺逗号的语法错 | `3:3: invalid JSON: invalid character '"' after object key:value pair` |
| 8 | `08-top-level-array.json` | 顶层为数组 | `1:1: top-level value must be a JSON object` |
| 9 | `testdata/bad/missing.json` | 文件不存在 | `1:1: cannot read config: file not found` |
| 10 | `testdata/bad/dir-config` | 路径是目录 | `1:1: cannot read config: path is a directory` |

原始输出见 `matrix.txt`。仅含嵌套未知键（`logging.colour`）的场景由 `TestNestedUnknownKeyOnly` 覆盖。

## Owner 4 个条件落点

| 条件 | 落点 |
| :--- | :--- |
| 1) 无 Go/Docker 环境必须实测、有则补容器证据 | macOS：`env-darwin-arm64.txt` 第 4–12 行（`command -v go`、`go version`、`command -v docker`、`docker version`）；Linux：`env-linux-amd64.txt` 第 5–7 行说明无目标机，第 9–20 行为容器补充证据（含容器内 go/docker 均未安装） |
| 2) 证据先脱敏 | 全部证据只含相对路径；`rss-darwin-arm64.txt` 由脚本把临时目录替换为 `<tmpdir>`、`$HOME` 替换为 `<home>`；无 hostname/IP/用户名/凭证 |
| 3) release 必须 pre-release、不设 latest | `gh release create prototype-m0-02 --prerelease --latest=false`，标题「M0 一次性原型，非产品版本」，附件为两个二进制 + `config.example.json` + `SHA256SUMS` + `summary.md` |
| 4) Linux amd64 未实跑即标未验证 | 本文件平台表第 2 行、`env-linux-amd64.txt` 第 5–7 行 |

## 已知限制

- macOS 二进制未签名、未公证，首次运行可能被 Gatekeeper 隔离（`xattr -d com.apple.quarantine`）。
- JSON 是原型配置格式，不是最终 K 线服务配置契约。
- 原型不监听端口、不连库、不连 OKX、不写日志文件。
