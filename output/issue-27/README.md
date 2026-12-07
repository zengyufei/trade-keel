# #27 T2 本地模拟撮合、账本与三模式隔离 — 交付说明与取证

> 票号：#27（REQ-T2-01 / REQ-G-04）　实施：FrontendBot 角色（`apps/desktop/**`）
> 契约：`docs/architecture/t2-execution-contract.md` §2 / §3 / §7 / §8
> 状态：**实现完成，`typecheck` / `build` / `npm test`（含三个静态扫描）全绿**。

## 1. 结论摘要

- 交付 `apps/desktop/src/trade/**` 纯 TypeScript 领域代码：定点 `Decimal`、取整口径、
  本地模拟撮合、持仓 / 已实现账本、命名空间仓储、沙盘执行器与交易所通道端口。
- 迁移只在 `src/storage/migrations.ts` **追加版本 3**（`003_t2_execution_tables`），
  创建契约 §8 剩余的 8 张业务表；不改 #20 的 `order_intents` / `audit_events`，
  不新建迁移目录，不另建 `schema_migrations`。
- 三模式 / 账户隔离落在**领域仓储层**（`TradeRepository`）：一个实例只服务一个
  `(mode, account_id)`，跨模式 / 跨账户读写抛稳定错误码 `trade_scope_violation`。
- 沙盘执行路径**不调用**注入的交易所通道；测试用 transport spy 断言写请求次数为 0。
  `demo` / `live` 在本阶段不可执行，只能用禁用连接状态与合成数据验证隔离。

## 2. 改动文件

| 路径 | 说明 |
| :-- | :-- |
| `apps/desktop/src/trade/decimal.ts` | 定点十进制：整数 + scale 8，解析 / 四则 / 比较 / 舍入 |
| `apps/desktop/src/trade/rounding.ts` | lot 向下、tick 方向取整、限价与止损口径、1% 距离校验 |
| `apps/desktop/src/trade/modes.ts` | 三模式与 `acct_*` 逻辑账户标识，命名空间断言 |
| `apps/desktop/src/trade/sandbox-match.ts` | 纯函数撮合：固定样本可逐项复算、无时钟无随机 |
| `apps/desktop/src/trade/position-book.ts` | 持仓状态机与未实现盈亏（不入已实现账） |
| `apps/desktop/src/trade/ledger.ts` | 只追加账本：已实现盈亏 / 费用 / 资金费 / 入出金 |
| `apps/desktop/src/trade/repository.ts` | 8 张表的 SQL 端口仓储，命名空间绑定 |
| `apps/desktop/src/trade/sandbox-executor.ts` | 沙盘执行：单事务落订单 / 成交 / 持仓 / 账本 |
| `apps/desktop/src/trade/transport.ts` | 禁用的交易所通道端口（本阶段不实现适配器） |
| `apps/desktop/src/storage/migrations.ts` | **仅追加**版本 3（Up / Down） |
| `apps/desktop/scripts/scan-trade-boundary.mjs` | 新增静态扫描，挂进 `npm test` |
| `apps/desktop/test/trade-*.test.mjs` | 6 个新测试文件（十进制 / 撮合 / 账本 / 隔离 / 迁移 / 边界） |
| `apps/desktop/package.json` | `test` 追加 `scan:trade` |

共享契约、`AGENTS.md`、`GLOSSARY.md`、`apps/desktop` 其它模块均未改动；
例外是两条**版本 bump 必然同步**的既有断言，见第 8 节。

## 3. 固定样本逐项复算

固定样本写在 `apps/desktop/test/trade-sandbox-match.test.mjs`，参考价 `99.50`、
滑点 `0.1%`、tick `0.01`、lot `0.001`、taker 费率 `0.05%`：

| 样本 | 项 | 计算过程 | 期望值 |
| :-- | :-- | :-- | :-- |
| A 第一片 | 数量 | `floor(0.400 / 0.001) × 0.001` | `0.40000000` |
| A 第一片 | 成交价 | `99.50 × 1 × 1.001 = 99.5995` → 买入向上取 tick | `99.60000000` |
| A 第一片 | 名义额 | `0.400 × 99.60` | `39.84000000` |
| A 第一片 | 费用 | `39.84 × 0.0005` | `0.01992000` |
| A 第二片 | 成交价 | `99.50 × 1.001 × 1.001 = 99.6990995` → 向上取 tick | `99.70000000` |
| A 汇总 | 均价 | `(39.84 + 59.82) / 1.000` | `99.66000000` |
| A 汇总 | 费用合计 | `0.019920 + 0.029910` | `0.04983000` |
| B 市价卖 | 成交价 | `99.50 × (1 - 0.001) = 99.4005` → 卖出向下取 tick | `99.40000000` |
| C 部分成交 | 余量 | `1.000 - 0.250` | `0.75000000` |
| D 限价不足 | 状态 | 限价 99.00 < 最差买价 99.60 → 不成交 | `open` |
| 平仓盈亏 | 已实现 | `(99.70 - 99.60) × 0.400` | `0.04000000` |

重复运行一致性：同一输入连续跑 50 次，`JSON.stringify(matchSandboxOrder(...))` 必须逐字节相同
（撮合是纯函数，不读时钟、不用随机数、不访问网络）。

成交片的 `fill_id` 后缀对应**原成交计划片的一基序号**，不是「实际成交结果的连续序号」；
因此跳过不可成交片时允许出现 `f001 → f003` 的断号，`slice_index` 同时保留原计划片的零基下标，
避免对账方把被跳过的计划片误判为成交丢失。`average_price` 明确按各片已舍入至 8 位的名义额之和
除以实际成交量，再舍入至 8 位；固定样本和测试均按此口径复算。

`matched_at` 在撮合入口校验为有效 RFC3339 UTC `Z` 形式，接受可选小数秒但不接受闰秒。
无时区、带偏移、无效日历日期、非法小时或换行等输入均以 `trade_invalid_argument` 拒绝。
省略 `fill_plan` 时以单片尝试全额撮合，仍受限价约束；显式传入空数组则以
`trade_invalid_argument` 拒绝，避免调用方误把空计划当成全额撮合。

## 4. 迁移 Up/Down 验证

- 版本序列：`1 → 2 → 3`（单调递增，版本 3 从 #20 head 继续）；`LATEST_SCHEMA_VERSION = 3`。
- Up 幂等；建表后全库 **11 张表**（10 张业务表 + `schema_migrations`），8 张 T2 表全部 `STRICT`。
- 唯一键：`positions (mode, account_id, instId, ownership)`；
  另对 `ownership='strategy'` 建 `(mode, account_id, base_ccy)` 部分唯一索引。
- 只追加：`fills` / `ledger_entries` 的 UPDATE / DELETE 被触发器直接拒绝。
- Down：逆序回滚；若 8 张表里**仍有数据**则整版本事务回滚并报错，不静默丢数据；
  清掉数据后才能回滚到版本 2。
- 失败版本 / 未知版本 / 超前版本：runner 明确报错并停止，不覆盖旧库。

## 5. 三模式 / 账户隔离

- 样本：`sandbox/acct_alpha`、`sandbox/acct_beta`、`live/acct_alpha` 三个作用域写同一个
  `client_order_id = ord-shared-0001` 与同名账户，彼此互不可见、不可写。
- 跨模式 / 跨账户读写抛 `trade_scope_violation`；写入行的 `(mode, account_id)` 与仓储绑定
  不一致也拒绝。
- 重启验证：关闭 `SqliteDriver` 后重新打开同一库文件，隔离仍然成立。
- `account_id` 拒绝路径形态、UID 明文与 32 位以上十六进制密钥形态。
- `demo` 模式执行时抛 `trade_mode_not_executable`，库里不产生任何订单 / 成交 / 账本行。

## 6. 运行命令与取证

在 `apps/desktop` 目录执行：

```sh
npm run typecheck   # tsc --noEmit
npm run build       # tsc + esbuild 打包 + 复制静态资源
npm test            # build + node --test test/*.test.mjs + 三个静态扫描
npm run scan:trade  # 单独跑交易边界扫描
```

命令与脱敏输出：

| 命令 | 结果 | 证据 |
| :-- | :-- | :-- |
| `npm run typecheck` | exit 0 | `output/issue-27/typecheck.txt` |
| `npm run build` | exit 0（tsc + esbuild） | `output/issue-27/build.txt` |
| `npm test` | exit 0；161 tests / 161 pass / 0 fail / 0 skipped；`scan:ipc` / `scan:storage` / `scan:trade` 均 0 违规 | `output/issue-27/npm-test.txt` |
| `npm run scan:trade` | 22 个目标（11 源 + 11 产物），0 违规 | `output/issue-27/scan-trade.txt` |
| 固定样本复算 | 全部命中期望值，重复 50 次逐字节一致 | `output/issue-27/fixed-sample-recompute.txt` |
| 迁移 Up/Down（CLI） | up→3；有数据 down 退出码 1（`--force` 同样拒绝） | `output/issue-27/migration-evidence.txt` |
| 三模式 / 账户隔离 | 同名订单三作用域互不可见；跨作用域读写 `trade_scope_violation`；交易所写请求 0；重启后仍隔离 | `output/issue-27/isolation-evidence.txt` |

> `npm test` 使用 `node --test test/*.test.mjs` 收集，新增 6 个 `trade-*.test.mjs` 共 48 条用例
> 全部通过，既有 113 条用例不受影响（除第 8 节说明的两条版本断言）。本轮复核新增覆盖：
> 成交计划跳片编号、各片名义额均价复算、RFC3339 UTC 时间边界、显式空成交计划拒绝。
> `npm-test.txt` 保留初版 156 条的日志，末尾附本轮 161 条的复验摘录。

## 8. 关于改动两个非 `trade-*` 测试文件

本票新增版本 3 后，两条**前置断言把 #20 的 head 写死**，任何合法的增量迁移都会让它们过期。
经协调方裁决，只做了下面两处最小改动，改法都是**从 `LATEST_SCHEMA_VERSION` 派生**，
不硬编码新版本号、不弱化成数量断言：

| 文件 | 原断言 | 改为 | 原因 |
| :-- | :-- | :-- | :-- |
| `test/default-services.test.mjs:86` | `database.status().currentVersion === 2` | `=== LATEST_SCHEMA_VERSION` | 断言的是 schema 版本本身 |
| `test/sqlite-storage.test.mjs:165` | `down.revertedVersions === [2]` | `=== [LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION - 1]` | `migrateDown(1)` 必须精确断言「回滚了所有高于 1 的版本」 |

`test/` 下其余文件仍未改动；除此之外只新增了 6 个 `trade-*.test.mjs`。

## 7. 已知问题 / 未验证项

- 本阶段**不连接** OKX 实盘 / 虚拟盘，不加载真实凭证，不接 K2 实时行情；
  `demo` / `live` 仅用禁用连接状态与合成数据验证隔离，不宣称已接入。
- 不实现策略信号 / 指标（#28）、交易所下单适配器、UI / IPC（#30）、风控阈值（#31）。
- 撮合规则是**沙盘自洽口径**，不是交易所撮合引擎行为；费用按成交名义额计算，
  资金费只提供账本条目构造器，不模拟结算周期。
- 未在 Windows / Intel macOS / Linux 实机跑；只在当前开发机上做 Node 单测。
- 断网下测试依赖全部本地构建产物与合成数据，不访问任何外部端点；静态扫描锁定
  `src/trade` 无 `fetch` / WebSocket / 交易所端点。
- 本机 `PATH` 上的 Homebrew Node 25.2.1 缺少运行库，验证改用 nvm Node 24.11.1；
  其它机器以各自的 Node 版本为准（`node:sqlite` 需要 Node ≥ 22.5）。
