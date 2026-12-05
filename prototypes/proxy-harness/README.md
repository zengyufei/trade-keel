# proxy-harness（Issue #10 WP1 测试面）

一次性测试面，验证 K 线服务与交易桌面端在 HTTP / HTTPS / SOCKS5 代理下的
REST、WebSocket 行为，以及失败与重连路径。不是产品代码，票结可整目录删除。

## 组成

| 组件 | 说明 |
| :--- | :--- |
| 端点 A | `okx` 链路，默认 `127.0.0.1`；同时提供 HTTP/HTTPS 的 REST 与 WS/WSS |
| 端点 B | `kline_service` 链路，默认 `127.0.0.2`；同上 |
| HTTP 代理 | 明文入口，支持 `CONNECT` 与绝对 URI 转发，Basic 认证 |
| HTTPS 代理 | TLS 到代理后再 `CONNECT`，Basic 认证 |
| SOCKS5 代理 | 用户名/密码认证（RFC 1928 + RFC 1929） |
| 矩阵 runner | 逐格独立进程、独立端口、独立日志目录，产物写 `output/issue-10/` |

端点记录每个请求的 run id、路径、协议、对端地址与时间戳，并只在回环上暴露
`/_admin/requests`（含 `direct` 计数）与 `/_admin/reset`。代理出站连接绑定
`PROXY_SOURCE_ADDR`（默认 `127.0.0.3`），所以端点看到非该地址的请求即为直连，
矩阵要求直连数恒为 0。

harness 另起一个只绑 `127.0.0.1` 的管理端口（就绪 JSON 里的 `admin_port`），
供矩阵在格子运行中切换故障与读取计数：

- `GET /_admin/stats`：三个代理入口的 `accepted` / `tunnels` / `cuts` /
  `auth_rejected` / `closed`。
- `GET /_admin/fault?scheme=<http|https|socks5>&mode=<none|unreachable|cut|cut-after-connect>`：
  切换注入档；`scheme` 省略时作用于全部入口。
- `GET /_admin/proxy/close?scheme=<...>`：关闭该入口的监听（计数仍可读），
  用于 `refused` 档。

## 入口

```sh
# 启动测试面（前台，打印一行 JSON 就绪信息）
./run.sh

# 跑完整矩阵 + canary 扫描（产物写 ../../output/issue-10/）
./run-matrix.sh

# 单独扫 canary（值用环境变量传，命令回显不出现）
./scan-canary.sh ../../output/issue-10
```

端口全部来自环境变量，传 `0` 由内核分配；变量清单见
`output/issue-10/env.txt`。

## macOS 前置

macOS 默认只绑定 `127.0.0.1`，需要先加两个回环别名（Linux 无此问题）：

```sh
sudo ifconfig lo0 alias 127.0.0.2 up
sudo ifconfig lo0 alias 127.0.0.3 up
```

`run.sh` 会在缺失时打印提示。

## 依赖

只依赖 `github.com/gorilla/websocket`：端点与代理都要处理 WebSocket 握手与帧，
标准库没有 WS 实现，手写握手/掩码帧容易引入与产品无关的缺陷，故用该库。
其余（HTTP、TLS、CA、SOCKS5）全部标准库。

## 故障注入

`PROXY_FAULT` 四档：

- `none`：正常转发。
- `unreachable`：接受连接后立即 RST（`SO_LINGER=0`），探针侧 `class=disconnect`。
- `cut`：转发 `PROXY_CUT_BYTES` 字节后同时关闭两端（REST 表现为响应截断）。
- `cut-after-connect`：隧道建立、握手与一次收发完成后，延迟
  `PROXY_CUT_DELAY_MS` 切断已建立的连接；矩阵随后用 `/_admin/fault` 把该入口
  切回 `none`，证明恢复后仍走同一代理且新连接成功。

`refused` 不是独立注入档：矩阵通过 `/_admin/proxy/close` 关掉入口监听，探针
拿到 `connection refused`（`class=unreachable`），与「接受后 RST」的
`class=disconnect` 区分。

认证失败不需要单独档位：把代理的 `PROXY_AUTH_PASS` 设成错误值、客户端仍用
canary，就得到 407 / SOCKS 认证失败。

## 桌面格

桌面两链路的 runner 接口已留出（链路名 + 端点 B），当前输出 `pending`，
等 #8 合并后由 FrontendBot 接入，未填任何假数据。
