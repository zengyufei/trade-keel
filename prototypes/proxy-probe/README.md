# proxy-probe（Issue #10 WP2 Go 探测）

一个 `probe` 二进制，按代理路径发一次 REST 或 WebSocket 请求，用于矩阵里
Go-okx 链路。不回落直连：代理路径失败即失败。

```sh
probe rest --proxy http://127.0.0.1:8080 --target http://127.0.0.2:9000/<run>/rest/ok \
  --expect success --timeout 5s
probe ws --proxy socks5://127.0.0.1:1080 --target ws://127.0.0.2:9000/<run>/ws \
  --reconnect 2
```

- `--proxy` 支持 `http://`、`https://`、`socks5://`；凭证只从
  `PROBE_PROXY_USER` / `PROBE_PROXY_PASS` 或 `--env-file` 读，不进 argv。
- 失败时退出码 1 并打印一行脱敏错误（`class=auth|disconnect|unreachable|timeout|error`）；
  成功退出 0。
- `--expect fail` 只影响 `result=expected|unexpected` 标记，不影响退出码语义。
- `--reconnect N` 在 WebSocket 断开后重试 N 次；全部失败时报
  `reconnect-exhausted after N+1 attempts`。
- `--canary` 指定需要从输出中替换掉的字符串。
- `--ca` / `PROBE_CA_FILE` 显式加载测试 CA（darwin 上 Go 的平台验证器会忽略
  `SSL_CERT_FILE`，所以不能只靠环境变量）。

## 依赖

- `github.com/gorilla/websocket`：客户端 WS 握手与帧；标准库无实现。
- 其余为标准库（HTTP、TLS、SOCKS5 客户端与 CONNECT 隧道均为自实现，便于在
  失败时精确分类，不引入额外网络栈）。
