# Issue #10 WP3 — 桌面 36 格代理矩阵（http / https / socks5）

状态：桌面 36 格已在本机跑完并通过；Go 链路 26 格沿用 `output/issue-10/` 既有结果，未重跑。
平台：macOS 27.0.1 / Apple M3 / arm64。Linux 无目标机，**未验证**。

## 1. 结果

**口径**：
- 这 36 格由 desktop-spike 的 Node 出站栈执行（`dist/proxy/probe.js`，源码 `src/proxy/**`），不是 Linux 目标机证据；
  证据在 `success-matrix.txt` / `fail-matrix.txt` / `reconnect.txt`，build = `1aa291c` / dmg `c3431e74…`
  （与下方安装版 app 同 commit、同包，`build.txt` 两行都指向这个可复算的包）。
- 安装版 app 另做 3 条 smoke（http/https/socks5），见 `app-smoke.txt`，**三条全绿**；host 与 probe 共用同一 `src/proxy` 栈，
  同一 build = `1aa291c` / dmg `c3431e74…`（matrix 与 app 同一次构建，不再区分两个包）。
  精度：安装版 host 当前只连 `ws://` 目标（spike 的 .env 配置是 ws 目标）；`wss`（目标 TLS）覆盖来自 probe 矩阵，不是安装版实测。
- 两者都不是 Linux 目标机证据。

| 分组 | 格数 | pass | 说明 |
| --- | --- | --- | --- |
| 成功矩阵 | 12 | 12 | 2 链路 × 3 代理入口 × REST/WS；https 入口走 TLS，ws 目标为 wss（含 http 代理 + wss、socks5 + wss） |
| 失败矩阵 | 18 | 18 | 2 链路 × 3 入口 × unreachable/auth/cut；class 分别为 disconnect/auth/disconnect |
| 重连矩阵 | 6 | 6 | 2 链路 × 3 入口；每格 `final=recovered` |
| 合计 | 36 | 36 | 每格 `direct=0`，`total_direct_requests=0` |

- 失败档 `unreachable` 的实际 class 是 `disconnect`（本矩阵的 unreachable 是 accept 后 RST）；
  `refused`（监听关闭 → `class=unreachable`）与静默代理（`class=timeout`）由**补充 2 格**覆盖，
  见 `extra-cells.txt`（标注「不计入 36 格契约」），36 格计数不变。
- 认证格：harness 持错误口令、桌面 probe 持正确口令 → http/https 407、socks5 auth failed，均 `class=auth`。
- 重连格口径：WS 建连并完成一次收发 → 代理切断已建立连接 → 保持注入 400 ms → 同端口停止注入 → 重连稳定 1.5 s；
  证据字段 `established_ms / cut_at_ms / recovery_ms / attempts / final=recovered`。本次 attempts=2、
  recovery_ms≈1916–1925（>1.5 s 稳定窗口 + 250 ms 退避）。

## 2. 并入的 #8 P2

- `ws-lifecycle` 事件已进 renderer（新增“生命周期事件/事件时间”行）与 `launch-report.json`（`lifecycle` 字段）；
  安装版实测 `lifecycle.event=ws-connected` 落盘。
  **错误口径**：`wsError` 是保留的兼容字段，当前恒为 null（`src/main.ts` 与 `launch-report-*.json` 里仍存在，renderer 的 `ws-error` 分支不会被触发）；
  连接/收发错误只经 lifecycle 里的 `class` 字段（`auth/unreachable/disconnect/timeout`）表达。
- 连接超时按阶段分类：代理/TLS/握手阶段无字节 → `class=timeout`；407/认证失败 → `class=auth`；
  refused → `unreachable`；RST/断开 → `disconnect`；重连日志带 `class`。#107 的重连语义保持不变（见 §4 用例）。

## 3. 未验证 / 已知限制

- Linux 桌面链路未验证（无目标机）。
- 真实睡眠唤醒（AC-5）仍未验证；重连格是进程内代理切断，不是睡眠唤醒。
- 桌面 `refused`（监听关闭）与 absolute-URI 转发未纳入 36 格；`refused`/`timeout` 由补充 2 格覆盖，WP2 Go 链路已有对应实现。
- 已支持：chunked REST 响应解析、socks5 no-auth 与 username/password 两种方法、WebSocket 帧长 16/64 位编码
  （control frame payload 上限 125 字节）。WS 连接在握手后不再有绝对死线，改为按数据重置的空闲死线（默认 60 s，`SPIKE_WS_IDLE_MS` 可覆盖）。
- 已知资源泄漏（本轮未修，后续单独处理）：`proxy-connect.ts` 失败路径 detach 后未 destroy socket，`ws-socket.ts` 非 101 响应未关 socket。
- Electron 主进程的 renderer 展示只做了事件行，未做完整 UI 设计。

## 4. 复跑命令

```zsh
# 1) 构建桌面产物与 probe
cd prototypes/desktop-spike
npm install
npm test                       # 22 passed
npm run build:dmg

# 2) 构建 harness（只读原型，输出到仓库外）
mkdir -p /tmp/issue10-bin
(cd prototypes/proxy-harness && go build -o /tmp/issue10-bin/harness ./cmd/harness)

# 3) 跑桌面 36 格（写 output/issue-10/desktop/，raw/ 不入库）
HARNESS_BIN=/tmp/issue10-bin/harness node tools/desktop-matrix.mjs

# 4) 复跑单格示例
NODE_EXTRA_CA_CERTS=<cell ca.pem> PROBE_PROXY_USER=proxy_user PROBE_PROXY_PASS=<canary> \
  node dist/proxy/probe.js rest --proxy http://127.0.0.1:<port> --target http://127.0.0.2:<port>/<run>/rest/ok
```

守住 #107 语义的用例（`npm test` 内）：

- 退避末档 10000 且持续重试：`test/reconnect.test.mjs` "backoff grows to the cap and keeps retrying"（断言 `[500,1000,2000,5000,10000,10000,10000]`）。
- `resume` 走 `reconnectNow()` 不进退避：`test/reconnect.test.mjs` "disconnect schedules backoff, and resume reconnects at once without waiting for it"。
- `error.message` 先过 `redact` 再进 lifecycle：`test/reconnect-redaction.test.mjs`（断言不含家目录、含 `<home>`）。

## 5. 证据

| 文件 | 内容 |
| --- | --- |
| `build.txt` | git head、dmg 字节数/SHA-256、Electron/Node、构建命令、构建前 status |
| `env.txt` | OS/CPU、两条基线、端口配置方式 |
| `success-matrix.txt` / `fail-matrix.txt` / `reconnect.txt` | 36 行逐格结果（含 class/direct/detail） |
| `extra-cells.txt` | 补充 2 格（refused→unreachable、timeout），不计入 36 格契约 |
| `app-smoke.txt` / `launch-report-<scheme>.json` | 安装版三 scheme smoke 与脱敏后的逐格 launch-report |
| `no-direct.txt` | 每格 direct 与合计（0） |
| `redaction.txt` | canary 命中 0、认证标记 0 |
| `raw/` | 每格 harness 证书、代理日志与 probe 日志（gitignore，不入库） |

桌面基线证据（#8）不重生成：`output/issue-8/build.txt`、`install.txt`、`launch.txt`、`rss.txt`、`sqlite.txt`、`summary.md`。
