# #66 证据包 — 实盘只读健康快照、可追踪告警与最后成功对账时间（REQ-T7-03）

本包交付的是**只读**健康快照：表达模式、连接/同步健康、可追踪告警与「最后成功对账时间」，并在**缺少结果时不给绿色「安全」**结论。

它**不是**「实盘托管已就绪」，也**不是**「真实账户健康已验证」：live 只读从不授予新增风险（`new_risk_allowed` 恒 `false`）、不开启托管（`managed` 恒 `false`）、不落任何业务表、不写 `audit_events`、不进 IPC。真实 OKX 只读适配器与真实连接健康信号属后项（需 owner 授权读真实凭证）。

口径来源：实现契约 v1（**520 行**，sha256 `cb303393ca6c97464bd62a4a53d78c4a855232abc94d0e7de328006e7f3ec6cb`，路径 `/tmp/archbot-66-implementation-contract.md`，开工前实算核对一致）。

## 本包内容

| 文件 | 内容 |
| --- | --- |
| `README.md` | 本索引、冻结身份与证据等级说明 |
| `verification.md` | 门禁 12 条退出码与计数、A-01…A-16 逐条结论、N-01…N-08 负向验证与还原证明 |
| `IMPLEMENTATION-REPORT.md` | 实现说明、契约条款对照、偏差与未验证项、「本版不做」清单 |
| `alerts-samples.md` | 十场景告警样例（脱敏） |
| `table-counts.md` | 六个业务表与 `audit_events` 行数前后对比 |
| `known-issues.md` | 未决项（Q-OWN-1/2/3）、后项与已知不可达形态 |
| `logs/` | 门禁 12 条原始输出、演练产物、负向验证日志与还原证明 |
| `logs/negative/` | N-01…N-08 变红日志、还原后 sha256 对照与复跑结果 |

## 演练产物（`logs/`）

- `drill-live-health.out.txt`：演练 stdout 证据（十场景顺序执行 + 事件流上限压力步）
- `drill-snapshots.json`：10 个场景的快照结论（不含账户号明文）
- `drill-alerts.json`：各场景告警清单（脱敏）
- `drill-table-counts.json`：六个业务表与 `audit_events` 行数前后对比（全部 0 → 0）
- `gate-01…12-*.txt`：门禁原始输出与真实退出码
- `gate-summary.json`：门禁 12 条汇总（命令 + 退出码）
- `negative/N-01…N-08.log`、`negative/negative-summary.json`：负向验证与还原证明

## 冻结身份

| 项 | 值 |
| --- | --- |
| 基线 | `827529a142809bb87516eb0b4471f8eecdb0c30f`（= `origin/main`，含 #65 / #67 / #69） |
| 分支 | `zengyufei/trade-keel-66-live-health` |
| 实现提交（head） | `14eb8a24473557ab62672eb467038cb359c20078` |
| tree | `e246ad26ebc110c38e571b4ee38b7ebf7fb45c45` |
| 父链 | 单亲链：`14eb8a2` ← `827529a` |
| 提交数 | 1（实现）+ 1（证据包） |
| merge 提交 | 0 |
| 推送 | 未推送（分支无上游跟踪，未执行 push / PR / merge） |

> 实现提交 `14eb8a2` 是**代码冻结点**；证据包落在其后的一个提交中。最终 head 见 ArchBot 冻结复跑时的实测值。

## 复跑命令

所有命令在 `apps/desktop` 下执行，并套沙箱：

```sh
cd apps/desktop
ln -s <既有 node_modules> node_modules     # 临时软链，用完删除、不入提交
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:credential
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:live
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:safety
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:compat
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:health
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run evidence:marker
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run drill:live-health
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run build
rm node_modules
```

## 结论

- 门禁 12 条全部退出码 0（详见 `verification.md`）。
- A-01…A-16 逐条断言全部通过（领域层与服务层两套测试，共 21 条新用例）。
- N-01…N-08 每条变异都让至少一条 A 断言变红，原样还原后 sha256 前后一致、`git diff` 为空、复跑全绿。
- 演练十场景全过：全场景 `new_risk_allowed=false`、`managed=false`；六业务表与 `audit_events` 0 → 0；事件流上限 100 生效。

## 证据等级

- **直接证据**：门禁退出码与原始输出、测试用例通过清单、演练产物、表行数、sha256 还原对照。
- **推断**：由命令输出推导的覆盖结论（例如「只读端口类型上无写方法」由类型断言 + 运行时成员检查 + 静态扫描三者共同支撑）。
- **未知（本版未验证）**：真实 OKX 侧连接健康信号与 wire 形态、真实凭证读取、任何交易所写接口、托管任务、生产 GUI / 打包验证。详见 `IMPLEMENTATION-REPORT.md` 与 `known-issues.md`。

## 硬边界

- 不联网（所有 `apps/desktop` 命令在 `sandbox-exec` 下执行）。
- 不读真实凭证；只使用合成替身，证据与日志对合成凭证 canary 与凭证形态字面量零出现（门禁 12 实测）。
- 无下单 / 撤单 / 改单 / 保护单写 / 账户配置写 / 设置杠杆 / 提币 / 划转调用；`scan:health` 对新源与产物零命中。
- 不新增 IPC 通道、不做 renderer / preload / UI、不改既有审计 action、不新增 `TradeErrorCode`、不新增对外 `reason_code`、不新增阈值常量（新鲜度复用 `LIVE_SYNC_MAX_DATA_AGE_MS`）。
- 零写入：不落业务表、不写 `audit_events`、不写 `risk_state`。
