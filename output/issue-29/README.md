# Issue #29 · Kline 0.2 REST 历史查询验收

## 配置与迁移

`kline serve --config <path>` 使用原有 `database` 配置和 `TRADE_KEEL_DB_PASSWORD`。`TRADE_KEEL_HTTP_PORT` 必填，设为 `0` 时由系统分配端口。`TRADE_KEEL_HTTP_HOST` 默认 `127.0.0.1`。配置文件字段沿用 K1。服务启动时检查 schema 版本，首次初始化由运维执行 `kline migrate up --config <path>`。

本票沿用既有 `candle`、`collect_task` 表和索引，没有数据库结构变更，因此不新增 Up/Down。隔离库仍执行既有迁移回归，包含升级、回滚、失败注入与 TLS。

## 实际运行与演示

在仓库根目录执行以下命令。Docker 脚本为每次运行生成临时测试密码，启动本地隔离容器并分配动态端口，测试结束后删除容器和匿名卷。

```sh
sh output/issue-29/run-integration.sh 18
sh output/issue-29/run-integration.sh 19
(cd services/kline && go build ./... && go test ./... && gofmt -l . && go vet ./...)
git diff --check 42266311..HEAD
```

`TestRestHistoryQueryIntegration` 创建 `tk_test_*_rest` 库，运行 `kline migrate up`，写入七条合成行情，以 `TRADE_KEEL_HTTP_PORT=0` 启动编译后的 `kline serve` 并走真实 HTTP 查询。复核步骤见测试的子用例，覆盖率预期为 `2/3`，缺口为查询区间中的第二小时，切换 `only_closed=false` 后返回该小时的未收盘条目。发送 `X-Contract-Version: kline.contract/v2` 得到 `409 contract_version_unsupported`。

`git-diff-check.log` 中的 diff-check 基线此前误记为 `ae4523df`，已更正为 PR #168 的真实基线 `42266311fec405ae0e4d69375dd62a48ef7ac489`；`ae4523df` 是该基线的祖先旧提交。两种基线复跑 `git diff --check` 退出码一致，均为 0，无空白问题。

## 版本与兼容

规范入口为 [行情数据契约 §4、§6、§7、§9.1](../../docs/architecture/market-data-contract-v0.1.md)。请求通过 `X-Contract-Version` 声明版本，缺省时使用服务版本。响应头与成功、错误响应体都声明 `kline.contract/v1`。同一契约名下按主版本判断兼容，数字次版本不参与判断。未知主版本、无效版本以及多重版本声明被拒绝。验收消费者在解释行情字段前检查响应版本，版本缺失或不兼容时禁用该数据作为新增风险决策依据。

样本为 [兼容 v1](../../services/kline/internal/contract/testdata/samples/compatible/rest-1h.json) 与 [不兼容 v2](../../services/kline/internal/contract/testdata/samples/incompatible/rest-v2.json)。两份样本除版本外内容一致。`samples.log` 记录实际运行的离线 schema 校验及退出码，`consumer_test.go` 验证消费结果。

## 验收对照

| 条件 | 断言入口 |
| --- | --- |
| 交易所、产品、标的、周期、时间窗、仅收盘，结果与已存数据一致 | `internal/itest/rest_test.go` 真实库过滤与逐行值比对。`internal/history/request_test.go` 检查产品匹配与交易所枚举 |
| 覆盖率、缺口、最新收盘、年龄与超范围拒绝 | `internal/itest/rest_test.go` 比较精确比例、缺口边界、最新收盘开盘时刻及据此推导的收盘后年龄。`internal/history/service_test.go` 覆盖健康边界与限额，`range_too_large` 返回错误信封 |
| REQ-G-02 显式版本、兼容规则和样本 | `internal/contract/{version,types}_test.go` 检查兼容性及冻结 schema 字段。`internal/httpapi/server_test.go` 检查 HTTP 版本冲突 |
| 最小消费者拒绝不兼容行情 | `internal/consumer/consumer_test.go` 验证 v1 可用、v2 禁止新增风险且在解释 K 线前拒绝 |
| 过滤、空区间、缺口、异常参数、版本不兼容和动态端口 | `internal/{history,httpapi,cli}` 单测与真实库端到端用例。空区间返回 `candles: []` 和完整缺口 |
| REQ-G-06 证据、配置、迁移及演示 | 本文件、`gates.log`、`samples.log`、`pg18.log`、`pg19.log`、`git-diff-check.log`、`run-integration.sh` |
| 自动化断言、隔离库、动态端口 | Go 用例与两版 PostgreSQL 隔离日志。无新增数据库结构变更 |
| 测试数据与维护权限 | 仅合成行情及临时测试凭证，未改共享契约及冻结证据 |
| 单 worker 独立构建、代理 fail closed、版本化行情出口 | `go build ./...` 与 `internal/okx` 既有代理回归。REST 只读 PostgreSQL，不调用桌面、策略、账户或交易所 |

## 已知问题

- 单实例读 PostgreSQL 会话串行执行查询。会话断开后目前需要重启 REST 进程恢复。
- `docs/architecture/k1-cli-and-config.md` 的命令与配置说明由 ArchBot 维护。REST 启动步骤见本验收包。
- 初次附加迁移回归使用默认 SSL 关闭的容器，既有 `tls_require_with_scram` 失败。脚本现按 `output/issue-15` 的隔离环境方式启用测试 TLS。

## 本版不做清单

- WebSocket 订阅与事件版本交由 #33 验收。
- 交易桌面、策略、风险决策执行、订单、账户及 T2 联调。
- 公网服务部署、多 worker 和 PostgreSQL 高可用。

## NOT VERIFIED

- 真实 OKX 行情源在线联调及生产代理连通性。已有本地代理 fail-closed 回归。
- 生产部署的容量、读库断连自动恢复，以及对外 TLS/鉴权配置。
- #33 订阅事件及交易端端到端接入。
