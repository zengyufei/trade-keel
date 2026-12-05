# Issue #8 — macOS 桌面样机与占位配置验证（M0）

状态：S1–S6 已在安装版上实测。S7 睡眠唤醒：owner 于 2026-12-05 取消该需求，未执行；AC-5 未满足，不得作为通过证据。
（AC-5 所需的有界重连、suspend/resume 事件与日志已实现：断线重连有单测 + 进程内代理断开实测，
resume 立即重连仅单测覆盖；这些都不作为睡眠唤醒的通过证据。）
平台：macOS 27.0.1 / Apple M3 / arm64。所有证据文件均脱敏（家目录 `<home>`、无用户名/hostname/真实 IP）。

## 1. 运行与验证命令

```zsh
cd prototypes/desktop-spike
npm install                 # ELECTRON_MIRROR 可选
npm test                    # 11 passed
npm run build:dmg           # 产出 dist-app/TradeKeelSpike-0.1.0-arm64.dmg

# 测试端点（端口由 env 传入，0 为内核分配）
SPIKE_WS_PORT=62540 node tools/ws-server.mjs
SPIKE_PROXY_PORT=62541 node tools/connect-proxy.mjs

# 安装并从 / 启动
hdiutil attach -nobrowse -readonly dist-app/TradeKeelSpike-0.1.0-arm64.dmg
cp -R "/Volumes/TradeKeelSpike 0.1.0 (M0 unsigned spike)/TradeKeelSpike.app" /Applications/
cd / && open -a /Applications/TradeKeelSpike.app
```

占位 `.env`（0600，不入库）：

```zsh
CFG="$HOME/Library/Application Support/trade-keel-spike"
mkdir -p "$CFG" && chmod 700 "$CFG"
MARKER=$(openssl rand -hex 16)
printf 'SPIKE_CONFIG_MARKER=%s\nSPIKE_WS_PORT=62540\nSPIKE_WS_PROXY=http://127.0.0.1:62541\n' "$MARKER" > "$CFG/.env"
printf '%s\n' "$MARKER" > "$CFG/.expected-marker"
chmod 600 "$CFG/.env" "$CFG/.expected-marker"
```

证据自动化钩子（仅测试用）：`--spike-auto-close-ms=<n>` 走正常 `window.close()`；`--spike-auto-quit-ms=<n>` 走 `app.quit()`。

## 2. 配置迁移说明

本票不涉及产品配置迁移：桌面端尚未有产品配置格式，样机使用独立目录
`~/Library/Application Support/trade-keel-spike/`，验证结束可整目录清理，不影响未来产品路径。

## 3. 演示步骤

1. 按上节写入占位 `.env`，启动测试 WS 服务器与 CONNECT 代理。
2. 从 `/` 执行 `open -a /Applications/TradeKeelSpike.app`。
3. 窗口显示：`.env` 已加载、marker 匹配、脱敏配置目录、SQLite 行数、经代理的 WS 连接与消息数、宿主 PID。
4. 关闭窗口（Cmd+W）：`ps` 仍能看到 main + host；`spike.db` 继续增长。
5. 菜单「退出（终止宿主）」或 Cmd+Q：main 与 host 退出，`ps` 无残留。

## 4. 测试摘要

- `npm test`：11 passed / 0 failed（dotenv、marker、端口、脱敏、固定目录；101 与首帧同包只投递 1 条；CONNECT 头分片解析；真实 WS server + 自写 CONNECT 代理的集成测试；重连 3 例：失败后按退避重连并恢复消息、断开后 resume 立即重连且旧连接消息被丢弃、默认退避表增长到 10 s 后重复 10000 并继续重试）。
- 安装版实测计时口径：`open -a` 调用瞬间为 t0，`windowReadyAt - t0` 记为启动到渲染 ready，
  其中 Electron bootstrap（t0→main.js）214–234 ms、窗口启动（main.js→ready-to-show）286–326 ms；
  热启动合计 0.520–0.554 s。安装后首次启动本轮未单独计时（上一版 dmg 测得 3.460 s）。
  关窗后宿主存活；显式退出后 0 残留。
- SQLite：建表/写入/读回成功；本轮安装后连续启动 `sqlite_probe` 15 → 21（每次启动写入并读回）；marker 原始字节不在 DB 中。
- WebSocket：经 `127.0.0.1` CONNECT 代理连接测试服务器，本轮快照（2026-12-05T07:03Z）累计 1,627 条 `ws_message` 落库。
  另做了一次**进程内断线实测（不是睡眠唤醒）**：停止代理 3.5 s，宿主按 500/1000/2000/5000 ms 退避，
  代理恢复后重连并继续累加；事件写入 `sleep-wake-live.log`（示例见 `sleep-wake-live-example.log`）。
- 空闲 RSS（ready 后 60 s 起、10 s 间隔；S7 重连 dmg 重采）：
  - 全进程：407,952 / 412,416 / 416,464 kB（min/median/max）
  - host：60,272 / 60,976 / 64,080 kB
- 安装包：120,756,451 bytes，SHA-256 `109545aa6e7f946520088c77c77537c91732efdf530094fff8f99dd9db2265b2`，ad-hoc 签名、无 quarantine。

## 5. 已知问题

- dmg 不签名、不公证；跨机器分发会被 Gatekeeper 拦截，处置见 README。
- 首次启动若 Electron 二进制未缓存，`npm install` 需下载约 100 MB（本机已缓存）。
- 渲染进程通过主进程转发的布尔值与脱敏路径展示状态，未实现完整产品 UI。
- S7 真实睡眠窗口未验证（owner 暂不安排）；有界重连（500 ms→1 s→2 s→5 s→10 s）与 suspend/resume 事件已实现，
  `resume` 立即重连路径只有单测覆盖。上文“进程内断线实测”只证明 socket 断开后的退避重连，不能当作睡眠唤醒证据。

## 6. 本版不做

- 不接 OKX、PostgreSQL、实盘/虚拟盘，不含交易内核、策略、订单/持仓。
- 不实现完整桌面骨架、密钥管理、更新系统、代理三协议矩阵（#10）与测量基线（#11）。
- 不支持 Windows；仅交付并验证 macOS arm64 安装版。

## 7. AC 落点

- AC-1 安装启动与记录（OS/CPU/版本/包体积/启动耗时/空闲内存）：`build.txt`、`install.txt`、`launch.txt`、`rss.txt`。
- AC-2 SQLite 写入/读回/重启保留：`sqlite.txt`。
- AC-3 测试 WebSocket 收数并可观察：`ws.txt`、窗口状态。
- AC-4 关窗宿主继续、显式退出终止：`proc.txt`、`window-closed.json`。
- AC-5 睡眠唤醒后经代理重连：owner 于 2026-12-05 取消该需求，未执行；AC-5 未满足，不得作为通过证据。（重连能力已完成：`src/host/reconnect.ts`、`sleep-wake-live.log` 示例、`npm test` 3 例、进程内代理断开实测；`resume` 路径仅单测，`sleep-wake.log` 仍为占位。）
- AC-6 固定配置目录与 0600：`config-dir.txt`、`env.txt`；`/private/tmp` 启动仍加载同一路径与 marker。
- AC-7 占位 `.env` 不入库/包/库、渲染不暴露 marker：`package-contents.txt`（`env_file_in_asar=0`、`marker_found_in_asar=no`）、`sqlite.txt`（`marker_bytes_in_sqlite=no`）、`env.txt`。
- AC-8 REQ-G-01 独立进程：`proc.txt` 显示独立 host 子进程；未嵌入 Go、未共享 Go 运行时。
- AC-9 REQ-G-07 仅 macOS：`build.txt`、`install.txt`；Windows 明确未验证。

REQ-G-06 六项：运行/验证命令（§1）、配置迁移（§2）、演示步骤（§3）、测试摘要（§4）、已知问题（§5）、本版不做（§6）。
