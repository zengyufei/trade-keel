# Issue #10 证据索引（WP1 测试面 + WP2 Go 探测）

| 文件 | 内容 |
| :--- | :--- |
| `env.txt` | 测试面/探测用到的环境变量、默认值、占位规则与本次运行环境事实 |
| `success-matrix.txt` | 成功矩阵 18 格 + TLS 解耦 4 格 + absolute-URI 1 格（Go-okx 11 格实跑，桌面两链路 pending） |
| `fail-matrix.txt` | 失败矩阵 27 格 + refused 3 格（Go-okx 12 格实跑，桌面两链路 pending） |
| `reconnect.txt` | 重连矩阵 9 格（Go-okx 3 格实跑：建立→切断→恢复，桌面两链路 pending） |
| `no-direct.txt` | 零直连判定：每格 direct=0，合计 0 |
| `ports.txt` | 每格实际端口（env 传 0，由内核分配） |
| `run-matrix.txt` | `run-matrix.sh` 完整输出（含 canary 扫描） |
| `redaction.txt` | 凭证脱敏实测 + canary 扫描结果（0 命中） |
| `boundary.txt` | 可写边界与 `git diff --stat` 核对 |
| `summary.md` | 平台结论、复跑方式、REQ-G-06 |
| `desktop/` | WP3 桌面证据：36 格矩阵（`success/fail/reconnect-matrix.txt`）、安装版 3 条 app smoke（`app-smoke.txt`）、两套 build 事实（`build.txt`） |

`raw/` 下是每格的原始材料（测试 CA 私钥、代理连接日志、probe 原始输出、每格端口与 TOML/日志），不入库（`raw/.gitignore` 只有 `*`）。

桌面两链路不在本目录的 Go 矩阵里跑：WP3 用 `prototypes/desktop-spike/tools/desktop-matrix.mjs`
在 `desktop/` 下单独取证（Node 出站栈 36 格 + 安装版 app 3 条 smoke），不要与本目录的 Go 行混算。
