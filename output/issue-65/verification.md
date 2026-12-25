# REQ-G-06 验收包 — #65 实盘账户只读同步（REQ-T7-02）

> 证据产物，不是规范。口径来源：`/tmp/archbot-65-implementation-contract.md`（**契约 v1.1**，sha256 `e9cf9d5c9be34606816322fd8c89e1786bb130ffdab5a5615e7596891b8660dd`，347 行）。
>
> 本包已按契约 v1.1 返工重生成：委托集合口径由「只取活动委托」改为「本次同步返回的全部委托」（`queryOrders` / `LiveOrder`），并新增两条回归断言 A-10 (a)/(b)。
>
> 脱敏：本包**不含**凭证值、凭证文件绝对路径与真实账户数据；合成标记只以「命中数 / 计数」形式出现。

---

## 1. 运行命令（真实退出码与计数）

工作目录：`apps/desktop`。全部命令在 **OS 级禁网沙箱** 内执行：

```sh
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:ipc
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:storage
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:trade
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run evidence:marker
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:credential
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run scan:live
```

原始输出见 `logs/`（每条命令一个 `.log`），负向验证见 `logs/negative/`。

| 命令 | 退出码 | 实测计数 | 日志 |
| --- | ---: | --- | --- |
| `npm run typecheck` | **0** | 无诊断输出 | `logs/typecheck.log` |
| `npm test` | **0** | tests **947** / pass **947** / fail **0** / skipped **0** / todo **0**（基线 919 + 新增 28） | `logs/npm-test.log` |
| `npm run scan:ipc` | **0** | 静态扫描结果：**0 违规** | `logs/scan-ipc.log` |
| `npm run scan:storage` | **0** | 存储边界扫描结果：**0 违规** | `logs/scan-storage.log` |
| `npm run scan:trade` | **0** | 交易边界扫描结果：**0 违规** | `logs/scan-trade.log` |
| `npm run evidence:marker` | **0** | 五项含标记字符数：host:snapshot **0** / IPC(ipc_bad_args) **0** / IPC(ipc_forbidden) **0** / 主进程日志 **0** / 渲染进程 DOM 文本 **0** | `logs/evidence-marker.log` |
| `npm run scan:credential` | **0** | loaded fields **3/3**；六面 output hits：SQLite **0**、logger **0**、error **0**、diagnostics **0**、model-input **N/A（NOT APPLICABLE）**；config `process.env` 引用 **0**；renderer/preload 禁用引用 **0**；模型输入引用 **0**；DB 字节文件 **1** 个、已注册密钥扫描器命中 **0**、直接字节命中 **0**；**阳性对照命中 3/3** | `logs/scan-credential.log` |
| `npm run scan:live` | **0** | 扫描文件 **6**；写接口标识命中 **0**；禁用词命中 **0**；`process.env` 命中 **0**；隔离违规 **0**；**阳性对照命中 7**（下单 / 撤单 / 改单 / 保护 / 意图 / 传输口 / 写端点各 1） | `logs/scan-live.log` |

依赖说明：验证期**未下载任何依赖**，临时软链本机既有离线工具链到 `apps/desktop/node_modules`（验证后已删除，不进提交；`apps/desktop/.gitignore` 的 `node_modules/` 模式不匹配软链，故全程以**显式路径** `git add` 提交，从未使用 `git add -A` / `git add .`）。

---

## 2. 配置迁移说明

**本票无迁移**：`apps/desktop/src/storage/migrations.ts` **零改动**，schema 不变，`schema_migrations` 版本集合不变。

原因（契约 §3.4）：

1. 本票**不写任何本地业务行**（`orders` / `fills` / `positions` / `ledger_entries` / `order_intents`），**也不写任何审计事件**。
2. 若把实盘持仓 / 委托写入本地 `positions` / `orders`，既有保护路径（`src/trade/protection.ts` 依**本地持仓**生成保护）会把它们当成可操作仓位，后续极可能触发保护单写接口 —— 直接违反本票「零写接口调用」。
3. 只读同步不产生状态变更，REQ-G-05 的审计对象（状态变更）不存在，无审计事件可写。
4. 落库方案须在 #210 冻结持仓与托管语义后另立票再判。

---

## 3. 演示步骤（全部本地合成数据，无网络、无真实凭证、无任何写入口）

1. **构建**：`cd apps/desktop && npm run build`。
2. **跑本票用例**：

   ```sh
   node --test test/trade-live-sync.test.mjs test/live-sync-service.test.mjs test/live-sync-credential-boundary.test.mjs
   ```

3. **看结论与未知清单**（最小可复现片段）：

   ```js
   import { LiveSyncService } from './dist/main/live-sync-service.js';
   import { makeScope } from './dist/trade/index.js';

   const service = new LiveSyncService({
     scope: makeScope('live', 'acct_live_service'),
     now: () => '2026-12-19T00:00:00Z',
   });
   const outcome = await service.syncOnce();
   // 一致路径：status=consistent、persisted=false、new_risk_allowed=false、unknowns=[]
   // 未知路径（把快照来源改成 demo_fake_confirmed）：
   //   status=unknown、new_risk_reason_code=unknown_state_reconcile_required、
   //   unknowns[0].diagnostic='source_not_verified'
   console.log(outcome.sync.status, outcome.sync.unknowns, outcome.log_line);
   ```

4. **看静态边界**：`npm run scan:live`（写接口标识 0 命中 + 阳性对照 7）与 `npm run scan:credential`（六面 0 命中 + 阳性对照 3/3）。
5. **看零落库**：`A-12` 用例建库、跑同步、再逐表计数，六张表行数均不变、无审计事件写入。

---

## 4. 测试摘要

`npm test`（含构建与既有三扫描）：**tests 947 / pass 947 / fail 0 / skipped 0 / todo 0**（基线 919，新增 28）。

新增用例与验收断言对应关系（A-01…A-14）：

| 断言 | 用例名 | 文件 |
| --- | --- | --- |
| A-01 只读端口零写能力 | `A-01 只读端口在类型与运行期都没有写能力` | `test/trade-live-sync.test.mjs` |
| A-02 四类只读同步 | `A-02 四类只读同步结论一致且不落库` / `A-02 服务层跑通四类只读同步且结论一致` / `A-02 服务层可用注入的合成数据集与只读端口` | `test/trade-live-sync.test.mjs`、`test/live-sync-service.test.mjs` |
| A-03 静态零写扫描 | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中` / `A-03 实盘模块与虚拟盘模块双向隔离（不互相 import）` | `test/live-sync-credential-boundary.test.mjs` |
| A-04 凭证按需与最小连接器 | `A-04 默认路径不读取任何凭证文件` / `A-04 凭证按需取用：只交 okx 连接器，未知字段被拒` / `A-04 装配真实只读端口时按需读凭证，且拒绝带写能力的端口` | `test/live-sync-service.test.mjs` |
| A-05 六面零泄露 + 阳性对照 | `A-05 凭证边界扫描可运行且六面零命中、阳性对照命中` / `A-05 live 槽合成占位值在六面均不出现` / `A-05 阳性对照：同样的检索方法能命中凭证值（证明上面的零命中不是空转）` | `test/live-sync-credential-boundary.test.mjs` |
| A-06 槽位不回退 | `A-06 槽位不回退：live 槽缺失、sandbox 槽、legacy v1 profile 一律被拒` / `A-06 服务层读取的凭证值不进入返回结构` | `test/live-sync-service.test.mjs` |
| A-07 模式 / 账户隔离 | `A-07 快照命名空间与请求不符时拒绝（不降级为查询失败）` / `A-07 端口抛出的命名空间越界原样重抛` / `A-07 非实盘命名空间的读取被拒绝` | `test/trade-live-sync.test.mjs` |
| A-08 新鲜度与来源 | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed` / `A-08 最大数据年龄是固定常量，调用方不能放大` | `test/trade-live-sync.test.mjs` |
| A-09 无法识别的仓位 | `A-09 无法识别的仓位进入未知清单且不被丢弃` | `test/trade-live-sync.test.mjs` |
| A-10 交叉对账 | `A-10 交叉对账五条规则各自给出正确诊断标签` / `A-10 (a) 委托集合含已终结（filled）委托及其成交 → 结论一致，不判 fill_without_order` / `A-10 (b) 委托集合缺失该已终结委托 → fill_without_order → 结论未知` | `test/trade-live-sync.test.mjs` |
| A-11 新增风险保持关闭 | `A-11 新增风险保持关闭（一致与未知两种结论）` | `test/trade-live-sync.test.mjs` |
| A-12 零落库 | `A-12 零落库：同步后六张表行数均不变且无审计事件` | `test/live-sync-service.test.mjs` |
| A-13 表述边界 | `A-13 实盘相关运行时文案不含禁用词` | `test/trade-live-sync.test.mjs` |
| A-14 门禁与回归 | `npm test` 全量 + 既有三扫描 + `evidence:marker`（见 §1） | — |
| 附加：端口异常脱敏 | `端口异常按状态未知处理且不记录原始异常文本` | `test/trade-live-sync.test.mjs` |
| 附加：日志脱敏 | `主进程脱敏日志不含账户号明文、金额与凭证` | `test/live-sync-service.test.mjs` |

**既有断言零改动且仍绿**：#61 的「新增风险保持关闭」断言（`src/trade/demo-sync.ts` 与 `test/trade-recovery.test.mjs` 用例 6）**未改动**，`npm test` 全绿（947/947）。

### 4.1 负向验证（新用例真能捕获退化）

方法：临时改坏被测逻辑 → 确认对应用例**确实变红** → **完整还原**（从备份 `cp` 恢复，不是手工反向编辑）→ 确认全绿。

还原证明（实测输出见 `logs/negative/negative-run.log` 的 `RESTORED: proof` 段）：

- `git diff --stat`：**空**；`git diff | wc -c` = **0**（被改文件与还原前逐字节一致）；
- `sha256` 前后相同：`src/trade/live-sync.ts` = `3aed398474336df6dd9218f9fc97fd7ba29e9878428c9f21609f46abe7ae0853`，`scripts/scan-live-readonly-boundary.mjs` = `c3bd22f4b420173eaa49fb443a997c11bb2f9d411d9713b8ec2d175e144c349f`；
- 还原后全量：**947/947，exit 0**（`logs/negative/restored-full.log`）。

v1 阶段同一方法的记录保留在 `logs/negative/*.v1.log`（未删除）；下表为 v1.1 返工后的复跑结果。

| # | 改了什么 | 变红的用例 | 还原后 | 日志 |
| --- | --- | --- | --- | --- |
| M1 | `persisted: false` → `persisted: true`（结果结构谎报已落库，命中 2 处） | `A-12 零落库…`、`A-02 四类只读同步结论一致且不落库`、`A-02 服务层跑通四类只读同步且结论一致`、`A-08 快照超龄…`、`主进程脱敏日志不含账户号明文、金额与凭证`（5 红） | 全绿 | `logs/negative/m1_persisted.log` |
| M2 | 去掉新鲜度判定（`nowMs - atMs > LIVE_SYNC_MAX_DATA_AGE_MS` → 与 `Number.MAX_SAFE_INTEGER` 比较） | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed`（1 红） | 全绿 | `logs/negative/m2_freshness.log` |
| M3 | 反转持仓数量自洽判定（`!expected.equals(...)` → `expected.equals(...)`） | `A-01`、`A-02`、`A-09`、`A-10`、`A-10 (a)`、`A-11`（6 红） | 全绿 | `logs/negative/m3_position.log` |
| M4 | 去掉「成交必须归属到本次委托集合」规则（`!ordersByClientId.has(...)` → 恒假） | `A-10 交叉对账五条规则各自给出正确诊断标签`、`A-10 (b) 委托集合缺失该已终结委托 → fill_without_order → 结论未知`（2 红） | 全绿 | `logs/negative/m4_fillrule.log` |
| M5 | 让 `scan:live` 跳过阳性对照（`controlHits = 0`） | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中`（1 红，扫描脚本自身也退出码 1） | 全绿 | `logs/negative/m5_scanctl.log` |
| **M6** | **把委托状态集合改回「只认活动委托」**（`LIVE_ORDER_STATES` 由 6 态收缩为 `new`/`open`/`partially_filled`，已终结委托判 `entity_not_recognized`） | **`A-10 (a) 委托集合含已终结（filled）委托及其成交 → 结论一致，不判 fill_without_order`**、`A-02`、`A-09`、`A-10`、`A-11`、`A-01`（6 红） | 全绿 | `logs/negative/m6_activeonly.log` |

M6 直接验证返工要点：契约 v1.1 的「集合覆盖成交」口径一旦退回「只认活动委托」，A-10 (a) 立即变红 —— 说明该回归断言确实锁住了本次修订，而不是空断言。

### 4.2 白名单外零改动核对

见回报正文第 4 项（`git diff --stat` 与逐路径 `git diff` 的真实输出）；`#61` 三文件、`src/trade/` 内除 `index.ts` 外的既有模块、既有测试文件、既有扫描脚本、`src/storage/**` 均 **0 差异**。

---

## 5. 已知问题

1. **真实 OKX 只读适配器未实现**：本票只交付**只读端口 + 本地合成替身 + 对账口径**。真实 HTTP 适配器（连接、限频、断线重连、签名）属待定项，需 owner 就「是否允许读取真实凭证、密钥保管与轮换（REQ-T7-04）」授权后另立票。
2. **凭证边界扫描此前不可用**：`scripts/scan-credential-boundary.mjs` 此前调用 `loadCredentialVault(profile)` 少传 `slot` → 抛 `credential_connector_unknown` → 退出码 1，且未接入 npm scripts。本票已修正为 `loadCredentialVault(profile, 'live')` 并新增 `scan:credential` 脚本（只加强、未弱化六面口径与阳性对照）。
3. **实盘快照不落库**（契约 §3.4）：本票刻意**不写**业务行与审计事件，结论只以 `LiveSyncResult` + 主进程脱敏日志呈现；代价是实盘持仓在本地不可见，落库方案待 #210 / T8 冻结后另判。
4. **诊断标签不对外**：未知原因只以内部标签（`source_not_verified` / `snapshot_stale` / `entity_not_recognized` 等 13 个）出现在 `unknowns[].diagnostic`，不进入任何对外 `reason_code`；对外仍只有既有两码。
5. ~~**活动委托口径**：已终结委托的成交会被判 `fill_without_order` → `unknown`~~ —— **契约 v1.1 已修复**：端口方法改为 `queryOrders`（返回 `LiveOrder`，状态含 `filled` / `canceled` / `rejected`），规则 1 按「委托集合是否覆盖本次成交」判定；替身数据集固定含「一笔活动委托 + 一笔已终结委托」及其各自成交，A-10 (a) 锁住一致路径、A-10 (b) 锁住缺失即未知。M6 负向验证证明该口径退化会被捕获。
6. **「请求 scope 非实盘」的错误码**：契约只规定「快照信封与请求不符 → `trade_scope_violation`」；本实现对「请求 scope 本身不是实盘」使用既有 `trade_invalid_argument`（契约 §6.1 形态非法），两者都是既有码，未新增错误码。

---

## 6. 本版不做清单（对应契约 §1「本票不含」与 §10 待定项）

| 不做项 | 归属 | 恢复条件 |
| --- | --- | --- |
| 真实 OKX 只读 HTTP 适配器（真实连接、真实凭证读取策略、限频、断线重连） | 独立票 | owner 就 REQ-T7-04 授权后另立票 |
| 实盘持仓 / 委托 / 成交落库与 #210 / T8 的衔接 | 随 #210 设计冻结 | #210 冻结持仓与托管语义后另判 |
| 界面呈现与监控告警 | T8 / 前端票 | 依赖 #210 与真实适配器 |
| REQ-T7-06 账户模式只读核对、REQ-T7-04 密钥轮换与急停 | T7 后续票 | 依赖本票 |
| 把 `scan:credential` / `scan:live` 并入 `npm test` 主链 | 后续维护票 | 本票只新增脚本，不改既有 `test` 链 |
| 任何下单 / 撤单 / 改单 / 保护单写入口、后台写任务、调度器、定时器 | 不做 | 本票边界：无写入口 |
| 新增 IPC 通道、新增领域错误码、迁移 | 不做 | 契约 §4 / §7 |
