# Desktop Spike (Issue #8, M0 one-off)

一次性 Electron + Node + SQLite + WebSocket 验证样机。**不属于产品构建链**，不挂 workspace，
不接 OKX/PostgreSQL/实盘，整目录可删除。

## 结构

- `src/main.ts`：Electron 单窗口；以 `ELECTRON_RUN_AS_NODE=1` 启动独立 host 子进程。
- `src/host/host.ts`：固定配置目录读取 `.env`、SQLite 建表/写入/读回、经代理连测试 WS。
- `src/host/ws-client.ts`：自写最小 WebSocket 客户端（RFC6455 文本帧含 continuation 分片、
  ping/pong；二进制帧忽略；只支持 HTTP CONNECT 代理；close/error 经 `onError` 上报）。
- `tools/ws-server.mjs`：测试 WS 服务器，端口取 `SPIKE_WS_PORT`（支持 `0`）。
- `tools/connect-proxy.mjs`：自写最小 HTTP CONNECT 代理，端口取 `SPIKE_PROXY_PORT`（支持 `0`）。
- `test/`：`node:test` 单测 + 真实 server/proxy 的 WS 集成测试。

## 命令

```zsh
cd prototypes/desktop-spike
npm install                     # Electron 下载可设 ELECTRON_MIRROR
npm test                        # build + 8 项自动测试
npm run build:dmg               # unsigned arm64 dmg -> dist-app/

# 测试端点（端口由环境变量传入；0 表示内核分配）
SPIKE_WS_PORT=62540 node tools/ws-server.mjs
SPIKE_PROXY_PORT=62541 node tools/connect-proxy.mjs
```

## 占位配置（验证用，不入库）

```zsh
CFG="$HOME/Library/Application Support/trade-keel-spike"
mkdir -p "$CFG" && chmod 700 "$CFG"
MARKER=$(openssl rand -hex 16)
printf 'SPIKE_CONFIG_MARKER=%s\nSPIKE_WS_PORT=62540\nSPIKE_WS_PROXY=http://127.0.0.1:62541\n' "$MARKER" > "$CFG/.env"
printf '%s\n' "$MARKER" > "$CFG/.expected-marker"
chmod 600 "$CFG/.env" "$CFG/.expected-marker"
```

`.env` 由 host 从固定路径读取，与启动 CWD 无关；渲染进程只收到 `loaded`/`markerMatch`
布尔值与脱敏路径，收不到 marker 值。

## 安装与运行

```zsh
hdiutil attach -nobrowse -readonly dist-app/TradeKeelSpike-0.1.0-arm64.dmg
cp -R "/Volumes/TradeKeelSpike 0.1.0 (M0 unsigned spike)/TradeKeelSpike.app" /Applications/
cd / && open -a /Applications/TradeKeelSpike.app
```

dmg 不签名、不公证，本机构建产物无 quarantine。若从网络传输后被 Gatekeeper 拦截，
可在“系统设置 → 隐私与安全性”选择“仍要打开”，或仅本机验证时执行
`xattr -dr com.apple.quarantine /Applications/TradeKeelSpike.app`。

关闭窗口后主进程与 host 继续运行；菜单「退出（终止宿主）」或 Cmd+Q 显式退出。

## 证据自动化钩子

仅用于证据采集，不影响正常启动：

- `--spike-auto-close-ms=<n>`：窗口就绪 n ms 后调用 `window.close()`（走正常关窗路径）。
- `--spike-auto-quit-ms=<n>`：窗口就绪 n ms 后 `app.quit()`。

## S7 睡眠唤醒

宿主内置最小重连：连接失败或断开后按 500 ms → 1 s → 2 s → 5 s → 10 s 持续重试（成功后退避归零），
重连成功继续累加 `received` 并落 SQLite。Electron `powerMonitor` 的 suspend/resume 经 host stdin
下发；监听随 `startHost()`/`stopHost()` 成对注册/移除，任何时刻只有一组监听，旧 host 或
已退出的子进程收不到事件。resume 会立即销毁旧 socket 并重连一次，不等退避。

事件写入固定目录的 `<config>/sleep-wake-live.log`（0600，UTC ISO 时间戳），每个事件一行 JSON：
`suspend`、`resume`、`ws-connected`、`ws-disconnected`（含 attempt/delayMs/error）、`ws-reconnected`。
不写入仓库路径。

真实睡眠窗口仍未验证：需要 owner 提供 5 分钟窗口后由 ArchBot 的脚本执行，
不在本原型内加 sudo 计划任务或自行触发 `pmset sleepnow`。
