# kline-bootstrap（M0 一次性原型）

这是 K 线数据服务 M0 的**一次性启动原型**，用来验证“单二进制 CLI + JSON 配置 + 优雅退出”的形态是否够用。它不是产品代码，不连接数据库、不连接 OKX、不监听任何端口。

## 配置契约

配置为 JSON，标准库解析，**未知键一律拒绝**，所有字段必填：

| 字段 | 类型 | 约束 |
| :--- | :--- | :--- |
| `version` | 整数 | 必须为 `1` |
| `service.name` | 字符串 | 非空，≤ 64 字节 |
| `service.environment` | 字符串 | `dev` / `staging` / `prod` |
| `logging.level` | 字符串 | `debug` / `info` / `warn` / `error` |
| `logging.format` | 字符串 | `text` / `json` |
| `shutdown_timeout_seconds` | 整数 | 1–300 |

示例见 `config.example.json`。

## 子命令

```sh
kline-prototype validate --config config.example.json
# ok config=config.example.json

kline-prototype run --config config.example.json
# ready
# （等待 SIGINT/SIGTERM，随后按 shutdown_timeout_seconds 优雅退出，退出码 0）
```

- `ready` 是 stdout 上的就绪信号；原型不监听端口，也没有健康检查端口。
- 错误只向 stderr 打印一行：`config error: <file>:<line>:<col>: <field path>: <reason>`，不回显配置内容或环境变量。
- 退出码：`0` 正常，`2` 配置错误，`1` 其它 IO/内部错误或用法错误。

## 测试

```sh
cd prototypes/kline-bootstrap
go test ./...
```

坏配置样本在 `testdata/bad/`，每个文件对应一类错误：缺字段、类型错、未知键、非法枚举、越界、空文件、语法错（第 3 行缺逗号）、顶层数组、文件不存在、路径是目录。

## 构建与测量

仓库根目录：

```sh
./scripts/build-kline-prototype.sh
./scripts/measure-prototype.sh dist/kline-prototype-darwin-arm64
```

构建脚本只产出 `darwin-arm64` 与 `linux-amd64` 两个静态二进制；测量脚本在全新临时目录中启动二进制并采样 RSS。

## 已知限制

- macOS 产物未签名、未公证，首次运行可能被 Gatekeeper 隔离。
- JSON 配置是原型格式，不是最终的 K 线服务配置契约。
- 原型不读取环境变量、不写日志文件、不做数据库迁移。
