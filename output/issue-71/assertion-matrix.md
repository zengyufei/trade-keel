# #71 断言矩阵（OA-01…OA-10 → 用例 → 实测读数）

> 契约 v1（sha256 `1dd4f4c0…f34647`）· 基线 `1a683bd1ed7ed75f3d02bd299dab9163b3c27302`
> 全部用例来自 `apps/desktop/test/trade-issue-71-auto-open-owner-live.test.mjs`，`npm test` 实跑通过（13/13）。
> 读数均为断言实际观察值；夹具为合成账户 `acct_issue_71_*`、合成价格，不含真实凭证。

| OA | 用例 | 关键断言 | 实测读数 |
| :--- | :--- | :--- | :--- |
| OA-01 | `#71 OA-01 同 (mode, account_id) 第二行被主键拒绝；非法 owner 被 CHECK 拒绝` | 首次插入成功；同键第二行抛约束错误；非法 owner 抛约束错误；行数不变 | 首插后行数 1；第二行 `storage_sql_error` + `detail.reason` 匹配 `UNIQUE constraint failed` / `PRIMARY KEY`，行数仍 1；清空后非法值 `owner_typo` 匹配 `CHECK constraint failed`，行数 0；`AUTO_OPEN_OWNERS = ['none','strategy_a','strategy_b']` |
| OA-02 | `#71 OA-02 缺行连续 resolve() 固定 strategy_a，read() 为 null，表行数仍 0` | 连续 3 次 `resolve()`；`read()`；`COUNT(*)` | 3× `strategy_a`；`read() = null`；`auto_open_owner` 行数 0；`DEFAULT_AUTO_OPEN_OWNER = 'strategy_a'` |
| OA-03 | `#71 OA-03 owner=none 两入口只出 display_only…，手工减仓/平仓/撤单仍成功` | A/B 入口回执；意图/订单/成交/账本/风控/持仓计数；回执审计 `reason_code`；ManualDesk 减仓/平仓/撤单 | A → `{kind:'display_only', reason:'auto_open_owner_not_strategy_a'}`；B → `{…, reason:'auto_open_owner_not_strategy_b'}`（时间门阻断 + B 未武装仍为 owner 显示态 → 证明 owner 闸在前）；`order_intents/orders/fills/ledger_entries/risk_state/positions` 全 0；`audit_events` 仅 +2 条展示回执且 `reason_code = null`、`after_state = {"kind":"display_only","reason":…}`；手工市价开仓 `filled`、比例减仓 `filled`（0.00500000）、全平 `filled`（position `closed`）、挂单 `open` → 撤单 `canceled`；owner 仍 `none` 且仅 1 行；`verifyConsistency().ok = true` |
| OA-04 | `#71 OA-04 A 入口遇 strategy_b、B 入口遇 strategy_a 均零写入，原因不落 reason_code` | 回执原因；零写入；审计行 `reason_code` | A(on B) → `auto_open_owner_not_strategy_a`；B(on A) → `auto_open_owner_not_strategy_b`；两次均 `order_intents/orders/fills/ledger_entries/risk_state/positions = 0`，`auto_open_owner = 1`，`audit_events` 各 +1；回执 `reason_code = null` |
| OA-05 | `#71 OA-05 持仓/未终态意图/未决订单各自阻断切换：只给三计数、零变更、清理后同请求成功` | `OwnerSwitchBlockedError` 三计数；owner/审计/占用行不变；连续重试仍拒；清理后同 `request_id` 成功 | 期望取自 `output/issue-58/samples/S58-01.json`：持仓 `{position:1,intent:0,order:0}`、未终态意图 `{0,1,0}`、未决订单 `{0,1,1}`；`code='owner_switch_blocked'`，`detail` 键恰为 `intent_count/order_count/position_count`；拒绝后 owner 仍 `strategy_a`、全表 scoped 计数与种入后一致、持仓 `state='open'/ownership='strategy'`、订单 `state='open'`、意图 `awaiting_submit`（无自动平仓/撤单/转移）；重试仍拒且审计 0；清理后 `switchBlockers()` 三 0，同请求返回 `strategy_b`，恰 1 条 `config.change` |
| OA-06 | `#71 OA-06 切换成功恰一条 config.change（字段逐项）；同请求幂等；异结果 trade_duplicate_id` | 审计字段逐项；幂等；异结果 | `event_id = evt_auto_open_owner_req_issue71:owner-switch`；`actor=user`；`action=config.change`；`entity_type=auto_open_owner`；`entity_id=strategy_b`；`before_state={"owner":"strategy_a"}`；`after_state={"owner":"strategy_b"}`；`reason_code=null`；`payload='{}'`；owner 行 1；同请求同结果重放后审计仍 1；同请求改 `none` → `trade_duplicate_id`，审计仍 1，`resolve()='strategy_b'` |
| OA-07 | `#71 OA-07 live scope 构造 StrategyAEntry/StrategyBEntry 抛 trade_mode_not_executable 且零表变化` | 构造抛出 + 全表零变化 | 两个构造均 `TradeError`、`code='trade_mode_not_executable'`；`globalCounts` 前后逐表相等 |
| OA-07 | `#71 OA-07 live/demo 会话写入口同码零写（复跑 #63 口径，不触执行器）` | demo/live 三写入口；live 强退审计；执行器 spy；零写 | demo/live：`submitIntent` / `cancelIntent` / `closePosition` 均 `code='trade_mode_not_executable'`；live：`appendForceExitAudit` 同码；`SandboxExecutor.prototype.execute` 调用 0；全表计数前后相等；`audit_events` 空。（demo 下 `appendForceExitAudit` 是虚拟盘专用合法入口，#63 未断言其拒绝，本用例同口径只做存在性检查。） |
| OA-08 | `#71 OA-08 src/main、preload、renderer 对 owner 与入场类 0 引用` | 三装配面对 7 个模式 0 命中；扫描面非空 | `src/main`、`src/preload`、`src/renderer` 全部源文件中 `AutoOpenOwner` / `auto_open_owner` / `StrategyAEntry` / `StrategyBEntry` / `auto-open-owner` / `strategy-a-entry` / `strategy-b-entry` 命中 0；扫描文件数 > 0 |
| OA-08 | `#71 OA-08 IPC 通道数仍为 13 且无 owner 通道` | `IPC_CHANNELS` 规模与命名 | 键 13、值 13、唯一值 13；无通道名匹配 `owner` / `auto-open` / `auto_open` |
| OA-09 | `#71 OA-09 auto_open_owner/AutoOpenOwnerStore 出现面只允许五个文件（注释/字符串抗误报）` | 去注释扫描器自检；`src/**.ts` 命中文档面 | 自检：注释提及 / `auto_open_owner_not_strategy_*` 字符串 → 不报；SQL 表名 / `new AutoOpenOwnerStore` → 报。实测命中集合恰为 `storage/migrations.ts`、`trade/auto-open-owner.ts`、`trade/index.ts`、`trade/strategy-a-entry.ts`、`trade/strategy-b-entry.ts` |
| OA-09 | `#71 OA-09 运行期仅一张 owner 表；迁移无第二张 owner 真值表` | `sqlite_master` owner 表；迁移 `CREATE TABLE` owner 名 | 迁移后 `sqlite_master` 中 owner 表 = `['auto_open_owner']`；迁移源码 owner 命名建表 = `['_auto_open_owner_down_guard','auto_open_owner']`（后者是 down 的「有行即回滚」临时守卫，不是第二张真值表） |
| OA-10 | `#71 OA-10 七项边界扫描真实退出码 0 且套餐已接线` | `package.json` 接线；七个扫描脚本子进程退出码 | 七项均在 `package.json scripts` 中；`scan:credential`/`scan:live`/`scan:safety`/`scan:compat`/`scan:health`/`scan:trade`/`scan:ipc` 以 `process.execPath` 子进程运行，全部退出 0 |

## 附：门禁读数（与 `logs/gates-summary.txt` 一致）

十三项门禁真实退出码全 0；`npm test` = 1177 tests / 1177 pass / 0 fail / 0 skipped / 0 todo（基线 1164，+13）。

## 附：本切片 git 证据（复核命令，结果见回交报告）

```sh
git diff --name-status 1a683bd1ed7ed75f3d02bd299dab9163b3c27302..HEAD
git diff --stat 1a683bd1ed7ed75f3d02bd299dab9163b3c27302..HEAD -- apps/desktop/src apps/desktop/scripts apps/desktop/package.json
git rev-parse HEAD:docs   # 期望 3901dbadf004351d22d535a77e99e1d412e48222（= 1a683bd:docs）
```
