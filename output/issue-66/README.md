# #66 证据包 — 实盘只读健康快照、可追踪告警、最后成功对账时间与只读健康视图（REQ-T7-03）

本包交付的是**只读**健康面：主进程健康快照（模式、连接 / 同步健康、可追踪告警、最后成功对账时间），以及**渲染进程可见的只读视图模型** `LiveHealthView` 与唯一一条 `live:health` 拉取通道。缺少结果时**不给绿色「安全」**。

它**不是**「实盘托管已就绪」，也**不是**「真实账户健康已验证」：live 只读从不授予新增风险（`new_risk_allowed` 恒 `false`）、不开启托管（`managed` 恒 `false`）、不落任何业务表、不写 `audit_events`；唯一 IPC 变更是**一条只读 `invoke` 通道**（无参数、无订阅推送、无自动轮询）。真实 OKX 只读适配器与真实连接健康信号属后项（需 owner 授权读真实凭证）。

契约版本：**v1 + R2 + … + R10 + R11**（冲突处以 R11 为准；R11 未覆盖的旧条款全部有效）。各份实算核对：

| 版本 | 行数 | 字节 | sha256 |
| --- | ---: | ---: | --- |
| v1 | 520 | 34446 | `cb303393ca6c97464bd62a4a53d78c4a855232abc94d0e7de328006e7f3ec6cb` |
| R2 | 235 | 21397 | `6ddff7d6fb442054bee0ab70f3fe3bee6fb905f66cbc567f139e755654ac460f` |
| R3 | 68 | 8383 | `523374be6597398a9e41706e37a5781b3078b55171f940bfd904e12ffd37717d` |
| R4 | 117 | 9147 | `7af6f0372729eae691db19d910522aa5ed76aed713007dddc6e84b39187f16dc` |
| R5 | 220 | 18341 | `687108c59c0c31db193982443e67eb3aa56f4dcb6864a604d19cb50838215dab` |
| R6 | 207 | 17051 | `2420402b27be9c2e895588196207e0422dc1ff20681dd0057bc37b79c67c68fb` |
| R7 | 113 | 8328 | `dd3eae31ec6a72e5e29dba4695065c1cbba4394e61bcface91b1a7349324a7b9` |
| R8 | 72 | 4691 | `43eab4d89df18309ed9ac4e0d970b651bce6fdd91c69424d246548726f85280b` |
| R9 | 105 | 8279 | `2bcf3660a093b2b5de48f6093a64fda3f15c04bbf7704c2d23a1f790df157deb` |
| R10 | 63 | 5590 | `91d11f8dff3a90149bd44df9f4446198c054d00020d35d8a8a72d150ef5d8f14` |
| R11 | 84 | 7600 | `816c7b3c92d1af44ea803892d6bce1798fdf6011c38072d21f584df2d8cf53f0` |

## 本包内容

| 文件 | 内容 |
| --- | --- |
| `README.md` | 本索引、冻结身份与证据等级说明 |
| `verification.md` | 门禁 14 条退出码与计数、A-01…A-17 逐条结论、V 主进程侧、N-01…N-09 / MY-01 / MY-02 负向验证、docs 三处比对 |
| `IMPLEMENTATION-REPORT.md` | 实现说明、R2/R5 落地对照、测试追加行号、偏差与未验证项、「本版不做」清单 |
| `alerts-samples.md` | 十场景告警样例（脱敏） |
| `table-counts.md` | 六个业务表与 `audit_events` 行数前后对比 |
| `known-issues.md` | R3 去重边界、文档归属定稿、Q-OWN 项、跨票后项与已知不可达形态 |
| `logs/` | 门禁 14 条原始输出、演练产物、负向验证日志与还原证明 |
| `logs/negative/` | N-01…N-09 / MY-01 / MY-02 变红日志、还原后 sha256 对照与复跑结果 |

## 演练产物（`logs/`）

- `drill-live-health.out.txt`：演练 stdout 证据（十场景顺序执行 + 事件流上限压力步）
- `drill-snapshots.json`：10 个场景的快照结论（不含账户号明文）
- `drill-alerts.json`：各场景告警清单（脱敏）
- `drill-table-counts.json`：六个业务表与 `audit_events` 行数前后对比（全部 0 → 0）
- `gate-01…14-*.txt`：门禁原始输出与真实退出码
- `gate-summary.json`：门禁 14 条汇总（命令 + 退出码 + 关键计数）
- `negative/*.log`、`negative/negative-summary.json`：负向验证与还原证明

## 冻结身份（切片 A / A+）

| 项 | 值 |
| --- | --- |
| 基线 | `827529a142809bb87516eb0b4471f8eecdb0c30f`（= `origin/main`，含 #65 / #67 / #69） |
| 分支 | `zengyufei/trade-keel-66-live-health` |
| v1 实现提交 | `14eb8a24473557ab62672eb467038cb359c20078`（tree `e246ad26ebc110c38e571b4ee38b7ebf7fb45c45`） |
| v1 证据提交 | `7a4cddd4a855eb004557b4f21fbe7eda2144eaf2`（tree `45eb698c710d201c0750eef4bb3f266bb1eaec2a`） |
| R2/R3 切片 A 提交 | `69765ae0738076aa78c74ed4c0be52cc58b71e74`（tree `62c4b1030511f54d868a306effdb80b4ac4005f7`） |
| R4/R5 收尾提交 | `db1e5a670308d540df483bf6cf3d8423f0990625`（tree `c24765366c18231ad5b0cf9692ccf38b6914467d`） |
| 证据包提交 | `469cb5db249f009e403ce286a2f4555f0b268c34`（tree `407d6f6d4d4c79fb3159d34bb817a81ea54f9aea`） |
| 门禁 11 记录 + 汇总提交 | `89bef2ba1901f44c4a95dba1ece5fb720735ba98`（tree `34a3961d5b963ace9ac3634e278c060e27820552`） |
| 切片 A 冻结 head | `608f8c9af60e44b90b5425d87706bc65fa8895d8`（tree `c2d018cb74da7b930840bd1ab2eec60cd52a1386`） |
| 切片 A+ 实现提交 | `b558b5c2a9b98b6fd9639e6767fbe07d28fde9ef`（tree `b62d9603a5710ac37940b33500093245d860de27`；父 = `608f8c9`） |
| 切片 A+ 证据提交 | `5784dcb376e101f96c27bc5ae0b71ada5b81a7dc`（tree `50f4ab68b8b6792384cd0b84b05c321cefa668e1`；父 = `b558b5c`） |
| 切片 A+ 门禁记录提交 / 冻结 head | `793ca567aaefe595c363f497ab22a8ad8f0cf966`（tree `e5a7ab16ab69193ec642a3c4a123d711ca9c84d3`；父 = `5784dcb`） |
| 父链 | 单亲链：`793ca56` ← `5784dcb` ← `b558b5c` ← `608f8c9` ← `89bef2b` ← `469cb5d` ← `db1e5a6` ← `69765ae` ← `7a4cddd` ← `14eb8a2` ← `827529a` |
| 提交数 | 切片 A 7 个；切片 A+ 追加 3 个（实现 + 证据 + 门禁记录）；A+A+ 合计 10 提交，已随 PR #230 合入 `origin/main` = `c240b8ab` |
| merge 提交 | 0 |
| 推送 | 未推送（分支无上游跟踪，未执行 push / PR / merge） |

> `db1e5a6` 是**代码 + 文档冻结点**；证据包落在其后的提交中。最终 head 见 ArchBot 冻结复跑时的实测值。

> R6 对本切片（A）的唯一影响是**分支名勘误**：以 `zengyufei/trade-keel-66-live-health` 为准（与本工作区实际分支 `refs/heads/zengyufei/trade-keel-66-live-health` 一致）；R6 的其余条款（设计契约基线、切片 B 断言范围与文案）不改变切片 A 的代码、测试、docs 三处与门禁。

> **R9 新增切片 A+**（在冻结 head `608f8c9` 之上追加提交，不改写切片 A）：只做生产装配（新增 `src/main/live-health-wiring.ts`、`index.ts` 两处追加）与证据刷新（N-03 / N-06 / N-08 在当前服务层 sha256 `8656fe64…` 上复跑、掩码边界写入 `known-issues.md`、契约版本链补到 R9）。R7 / R8 只约束切片 B（设计 v1.1 基线与 M-13 读取中不显示旧值），对切片 A / A+ 无代码影响；R9 §3 明确 docs §10.7 **不改**（既有文字「绝不含明文」已覆盖），docs 三处文本与逐字节比对结论沿用。

## 冻结身份（切片 A++）

| 项 | 值 |
| --- | --- |
| 基线 | `c240b8abdf8428af3ae09630f84ab080de488679`（= `origin/main`，PR #230 合入 A+A+ 10 提交；tree `e5a7ab16…84d3`） |
| 分支 | `zengyufei/trade-keel-66-slice-b`（旧分支 `zengyufei/trade-keel-66-live-health` 不动，仅作本地来源） |
| A++ 实现提交 | `134c84cc8f902e2f6d88ef6a987ca7fc475ab7dd`（tree `765f22fdb95d31298c6c95a194c340ac3b87f133`；父 = `c240b8ab`） |
| A++ 证据提交 | `d6d0fec8181944132388189d2f77a48658f2d9ba`（tree `68d7990f92fc9a1b69440a486a1abe4bd5a1e951`；父 = `134c84c`；evidence-only 提交，仅 `output/issue-66/**`） |
| A++ 门禁记录提交 | 证据提交之后的门禁 11–14 记录提交（`git rev-parse HEAD` 即冻结 head；日志均带 `head_sha = d6d0fec`） |
| 父链 | 单亲链：`A++门禁记录` ← `A++证据` ← `134c84c` ← `c240b8ab`（首提交父 = `c240b8ab`） |
| merge / push | 0 merge；未 push |

> **R11 新增切片 A++**：`LiveHealthView` 追加第 11 字段 `data_source`（仅 `synthetic` / `adapter`，位置末尾），来源只透传 `provider.source`；provider 缺省/非法来源在服务构造即 `TradeError(trade_invalid_argument)`，经 wiring 归一 `ipc_internal`；`scope` getter 全异常归一；docs §10.7 仅追加一行；`scan:health` 端口成员白名单仅加 `source`。切片 B 负责来源徽章与 `V-21`。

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

门禁 13 / 14 的核对脚本在仓库外运行、不进提交：

```sh
# 门禁 13：六测试文件 + 清单探针 + scan:ipc
node /tmp/tk66-gates-13-14.mjs
# 门禁 14：R4 §2.1/§2.2 逐字节 + R5 §10.7 剥离 R11 授权行后逐字节（R11 §1.5）
python3 -I /tmp/tk66-doc-verify-r11.py /tmp/archbot-66-implementation-contract-r5.md \
  /tmp/archbot-66-implementation-contract-r4.md \
  docs/architecture/desktop-ipc-contract.md /tmp/tk66-r11-cmp
```

> 两个脚本的路径与内容属于本次核对工具，不是仓库产物；若脚本丢失，可用 `verification.md` §7 记录的 sha256 与 `logs/gate-14-doc-append.txt` 的完整 diff 复现比对结论。

## 结论

- 门禁 14 条全部通过（12 条 v1 基线 + R2 通道登记 + R5 文档逐字核对）；切片 A+ 与 A++ 均在同一 head 复跑十门禁与门禁 11–14，全部退出码 0 / pass。
- `npm test` **1076 / 1076** 通过、0 失败（v1 1038 → 切片 A 1063 → A+ 1069 → A++ 1076，本轮 +7 条 A-28 用例）；`trade-time-gate-set-ipc.test.mjs` **未修改**，I-1 / I-7 自然转绿。
- `live:health` 恰好一条（清单共 13 条、renderer 可调用 12 条）；`IPC_MANIFEST` 末项 == 文档 §3 表末行。
- A-01…A-17 逐条通过；R3 追加的 A-17 与合成 degraded 用例已落地；A-07 按 R3 为条件式；**A-28**（视图 11 字段 + 来源两值 + 缺/非法 source 构造拒绝）通过。
- 切片 A+ 生产装配：`createLiveHealthPort` 把当前会话命名空间适配为 `LiveHealthViewPort`，真实应用不再恒回 `ipc_internal`；六条装配用例全绿（详见 `verification.md` §9）。
- 切片 A++：`LiveHealthView` 追加 `data_source`（`synthetic` / `adapter`），来源只透传 `provider.source`；当前生产来源为本地合成 provider，真实适配器为后项。
- N-01…N-09 / N-09R11 / MY-01 / MY-02 每条变异都让目标断言变红；N-03 / N-06 / N-08 已在 A++ head 的服务层 sha256 `ea16f21e…df95f5` 上复跑，红集不变，还原后 28/28 绿；N-09R11 命中 A-28 两条构造校验。
- 演练十场景全过：全场景 `new_risk_allowed=false`、`managed=false`；六业务表与 `audit_events` 0 → 0；事件流上限 100 生效。
- docs 三处逐字节等于契约文本（`row-3` / `row-5` / `section-10.7-v2` 三处 PASS）；切片 A++ 对 docs **仅 §10.7 追加 `data_source` 一行**（+1/−0），其它 `docs/**` 零 diff。

## 证据等级

- **直接证据**：门禁退出码与原始输出、测试用例通过清单、演练产物、表行数、sha256 还原对照、docs 逐字节比对与 diff。
- **推断**：由命令输出推导的覆盖结论（例如「只读端口类型上无写方法」由类型断言 + 运行时成员检查 + 静态扫描三者共同支撑）。
- **未知（本版未验证）**：真实 OKX 侧连接健康信号与 wire 形态、真实凭证读取、任何交易所写接口、托管任务、界面呈现（切片 B）、生产 GUI / 打包验证。详见 `IMPLEMENTATION-REPORT.md` 与 `known-issues.md`。

## 硬边界

- 不联网（所有 `apps/desktop` 命令在 `sandbox-exec` 下执行）。
- 不读真实凭证；只使用合成替身，证据与日志对合成凭证 canary 与凭证形态字面量零出现（门禁 12 实测）。
- 无下单 / 撤单 / 改单 / 保护单写 / 账户配置写 / 设置杠杆 / 提币 / 划转调用；`scan:health` 对新源与产物零命中。
- 只新增一条只读 IPC 通道（`live:health` / `invoke` / 无参数），无订阅推送、无自动轮询、无后台定时器；不写 `src/renderer/**`（界面归切片 B）；不改既有审计 action、不新增 `TradeErrorCode`、不新增对外 `reason_code`、不新增阈值常量（新鲜度复用 `LIVE_SYNC_MAX_DATA_AGE_MS`）。
- 零写入：不落业务表、不写 `audit_events`、不写 `risk_state`。
