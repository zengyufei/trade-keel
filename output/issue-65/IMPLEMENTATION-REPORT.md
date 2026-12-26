# #65 实现回报（BackendBot → 派单方）

口径来源：**契约 v1.1** `/tmp/archbot-65-implementation-contract.md`（sha256 `e9cf9d5c9be34606816322fd8c89e1786bb130ffdab5a5615e7596891b8660dd`，347 行，行数与 sha256 实测一致）。
本报告为 **v1.1 返工后**的版本（裁定 1 已落实：`queryOrders` / `LiveOrder` / 集合覆盖成交 + A-10 (a)(b)），替换 v1 版陈述。
验收证据见同目录 `verification.md` 与 `logs/`。

---

## 1. 新 head / tree / 父（`git rev-parse` 实测）

| 项 | 值 |
| --- | --- |
| HEAD（返工提交，报告文件提交前的链上末位） | `2b3eac28904dad8d05347441774092943e398526` |
| tree | `1441b8613936d571ec4c81d28d590a1bb5cff419` |
| HEAD^ | `03325290407b5523f1a827e3ab76050620894bb1`（契约 v1.1 冻结 head） |
| 基线（= `origin/main`） | `25f2b4a5e6e6a3148319b91f8d43b6116c1e2058` |

> 证据包更新与日志行尾清理作为链上最后两个提交加入（`5f0f75c` 证据包、本次清理），故最终 HEAD 比上表多两位；最终链以 `git log --oneline 25f2b4a..HEAD` 为准（均为单父线性追加）。

## 2. 单父链与工作树干净证明

```
$ git log --oneline 25f2b4a..2b3eac2
2b3eac2 fix(trade): #65 只读同步委托集合按契约 v1.1 改为 queryOrders（含已终结委托）
0332529 docs(evidence): #65 实现回报补注最终 HEAD 的读法
76a598a docs(evidence): #65 实现回报（10 项逐条：…）
b3ad746 chore(evidence): #65 typecheck 日志去掉末尾空行
73fc2b9 chore(evidence): #65 证据日志去除行尾空白
420013f docs(evidence): #65 验收证据包（REQ-G-06 六项齐全 + 负向验证记录）
0dd483b feat(desktop): #65 实盘账户只读同步（只读端口 + 交叉对账 + 风险闸门）

$ git log --format='%h parents=%p' 25f2b4a..2b3eac2
2b3eac2 parents=0332529
0332529 parents=76a598a
76a598a parents=b3ad746
b3ad746 parents=73fc2b9
73fc2b9 parents=420013f
420013f parents=0dd483b
0dd483b parents=25f2b4a

$ git log --merges 25f2b4a..2b3eac2 | wc -l
0

$ git status --porcelain | wc -l
0
```

- 每个提交**单一父**，线性追加在基线之上：无 rebase / squash / 历史折叠 / 改基 / 换分支 / force push。
- 未 push、未建 PR、未合并；远端 `origin` 上不存在本分支。
- **`node_modules` 软链处置**（按派单方补充要求）：`apps/desktop/node_modules` 软链在验证期间存在（指向本机既有离线工具链），**验证结束后已删除**；全程提交只用**显式路径** `git add <具体文件>`，**从未**使用 `git add -A` / `git add .`；未误提交软链（`git status --porcelain` 为 0 行）。
- `git diff --check 25f2b4a HEAD` → **退出码 0**（无空白告警）。

## 3. 改动文件清单与逐文件行数（`git diff --stat` / `--numstat`）

### 3.1 本次返工提交（`git diff --numstat 0332529 2b3eac2`，全部在裁定 1 范围内）

| 文件 | 行数 | 性质 |
| --- | ---: | --- |
| `apps/desktop/src/trade/live-sync.ts` | +42/−21 | 改动（`LiveActiveOrder`→`LiveOrder`、状态集合 6 态、`queryActiveOrders`→`queryOrders`、规则 1 注释与诊断文案） |
| `apps/desktop/src/main/live-sync-fixture.ts` | +58/−13 | 改动（替身追加一笔已终结委托及其成交，持仓/费用/保证金同步自洽） |
| `apps/desktop/src/trade/index.ts` | +1/−1 | 改动（**仅**导出类型更名 `LiveOrder`） |
| `apps/desktop/test/trade-live-sync.test.mjs` | +88/−10 | 改动（`queryOrders`、默认含已终结委托、A-02 补断言、新增 A-10 (a)(b)） |
| `apps/desktop/test/live-sync-service.test.mjs` | +5/−0 | 改动（A-02 服务层补断言：默认替身含 ≥1 已终结委托及其成交） |
| `apps/desktop/test/fixtures/live-readonly-account.json` | +35/−3 | 改动（fixture 含两笔委托：`partially_filled` + `filled`，及其各自成交） |

合计 **6 files changed, 229 insertions(+), 48 deletions(-)**；**未新增任何文件**（`git diff --name-status 0332529 2b3eac2` 全为 `M`，无 `A`/`D`）。

### 3.2 整条分支相对基线（首次交付 + 返工，`git diff --stat 25f2b4a 2b3eac2`）

实现与测试（11 项）：`src/trade/live-sync.ts` +920、`scripts/scan-live-readonly-boundary.mjs` +281、`test/trade-live-sync.test.mjs` +468、`test/live-sync-service.test.mjs` +264、`test/live-sync-credential-boundary.test.mjs` +125、`src/main/live-sync-fixture.ts` +245、`src/main/live-sync-service.ts` +146、`test/fixtures/live-readonly-account.json` +101、`src/trade/index.ts` +21、`package.json` +2、`scripts/scan-credential-boundary.mjs` +1/−1。

证据包（`output/issue-65/**`）：`verification.md`、`IMPLEMENTATION-REPORT.md`、`README.md`、`logs/`（8 条命令原始输出 + `logs/negative/` M1—M6 退化输出 + v1 阶段记录 `*.v1.log` + 还原后全量输出 + `negative-run.log` 驱动记录）。

2b3eac2 时点合计：**28 files changed, 5963 insertions(+), 1 deletion(-)**（证据包更新提交会在此基础上再增若干行，以 `git diff --stat 25f2b4a HEAD` 实测为准）。

## 4. 白名单外零 diff 实测

```
$ git diff --name-status 0332529 2b3eac2
M	apps/desktop/src/main/live-sync-fixture.ts
M	apps/desktop/src/trade/index.ts
M	apps/desktop/src/trade/live-sync.ts
M	apps/desktop/test/fixtures/live-readonly-account.json
M	apps/desktop/test/live-sync-service.test.mjs
M	apps/desktop/test/trade-live-sync.test.mjs

$ git diff --stat 25f2b4a 2b3eac2 -- \
    apps/desktop/src/trade/demo-sync.ts \
    apps/desktop/src/main/demo-sync-service.ts \
    apps/desktop/src/main/demo-sync-fixture.ts | wc -l
0
```

- 返工 6 个文件**全部落在裁定 1 的改动范围上限内**；`live-sync-service.ts`、`live-sync-credential-boundary.test.mjs`、`scan-live-readonly-boundary.mjs` **未被改动**（旧标识 `queryActiveOrders` 原本就不存在于扫描脚本中，实测确认）。
- **既有测试文件 0 改动**：`trade-live-sync.test.mjs` / `live-sync-service.test.mjs` / `live-readonly-account.json` 均为本票在首次交付中**新增**的文件，返工只改本票自建文件，未触碰任何既有测试。
- `#61` 三文件：`git diff --stat 25f2b4a 2b3eac2 -- src/trade/demo-sync.ts src/main/demo-sync-service.ts src/main/demo-sync-fixture.ts` 输出 **0 行**。
- `src/trade/` 内：`git diff --name-only 25f2b4a 2b3eac2` 仅 `src/trade/index.ts`（白名单允许改动，仅导出）与 `src/trade/live-sync.ts`（白名单新增），**其余既有模块 0 差异**（含 `errors.ts` / `modes.ts` / `repository.ts` / `protection.ts` / `intent-admission.ts` / `time-gate*.ts` / `manual-audit.ts`）。
- `src/renderer/**`、`src/preload/**`、`src/main/ipc-manifest.ts`、`src/main/host-ipc.ts`、`src/main/index.ts`、`src/main/trade-session.ts`、`src/config/**`、`src/storage/**`、`src/services/**`、`src/host/**`、`scripts/scan-ipc-boundary.mjs`、`scan-storage-boundary.mjs`、`scan-trade-boundary.mjs`、`marker-check.mjs`、`docs/**`、`AGENTS.md`、`contracts/**`、`services/**`、`.out-of-scope/**`、根 `README.md` / `GLOSSARY.md`：**全部 0 差异**。
- 未新增 IPC 通道、未新增领域错误码、无迁移、无写入口、无托管/后台写任务。

## 5. §9 全部 8 条命令的真实退出码与计数

全部在 `apps/desktop/` 目录、`sandbox-exec -p '(version 1) (deny network*) (allow default)'` 禁网 profile 下执行；返工提交后在 `2b3eac2` 上**完整复跑一遍**（下表为复跑实测）。

| 命令 | 退出码 | 计数 |
| --- | ---: | --- |
| `npm run typecheck` | 0 | 无诊断 |
| `npm test` | 0 | tests **947** / pass **947** / fail **0** / skipped **0** / todo **0**（基线 919，新增 28） |
| `npm run scan:ipc` | 0 | **0 违规**（7 个目标） |
| `npm run scan:storage` | 0 | **0 违规**（28 个目标） |
| `npm run scan:trade` | 0 | **0 违规** |
| `npm run evidence:marker` | 0 | 五项含标记字符数：host:snapshot **0** / IPC(ipc_bad_args) **0** / IPC(ipc_forbidden) **0** / 主进程日志 **0** / 渲染进程 DOM 文本 **0** |
| `npm run scan:credential` | 0 | loaded **3/3**；六面 output hits：SQLite **0** / logger **0** / error **0** / diagnostics **0** / model-input **N/A（NOT APPLICABLE）**；config `process.env` **0**；renderer/preload 禁用引用 **0**；模型输入引用 **0**；DB 字节文件 1 个、已注册密钥扫描器命中 **0**、直接字节命中 **0**；**阳性对照 3/3** |
| `npm run scan:live` | 0 | 扫描文件 **6**；写接口标识命中 **0**；禁用词命中 **0**；`process.env` 命中 **0**；隔离违规 **0**；**阳性对照 7**（下单 / 撤单 / 改单 / 保护 / 意图 / 传输口 / 写端点各 1） |

原始输出：`output/issue-65/logs/*.log`（均为 2b3eac2 之后复跑）。

## 6. A-01…A-14 逐条结果 + 对应用例名 + 证据路径

| 断言 | 结果 | 对应用例 | 证据 |
| --- | --- | --- | --- |
| A-01 只读端口零写能力 | 通过 | `A-01 只读端口在类型与运行期都没有写能力`（Proxy 包装后写方法访问计数恒 0；类型断言 `LIVE_READ_ONLY_PORT_IS_WRITE_FREE=true`） | `test/trade-live-sync.test.mjs`、`logs/npm-test.log` |
| A-02 四类只读同步 | 通过 | `A-02 四类只读同步结论一致且不落库`、`A-02 服务层跑通四类只读同步且结论一致`（含断言：默认替身数据集含 ≥1 已终结委托及其成交）、`A-02 服务层可用注入的合成数据集与只读端口` | 同上 |
| A-03 静态零写扫描 | 通过 | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中`、`A-03 实盘模块与虚拟盘模块双向隔离（不互相 import）` | `logs/scan-live.log`、`test/live-sync-credential-boundary.test.mjs` |
| A-04 凭证按需与最小连接器 | 通过 | `A-04 默认路径不读取任何凭证文件`、`A-04 凭证按需取用：只交 okx 连接器，未知字段被拒`、`A-04 装配真实只读端口时按需读凭证，且拒绝带写能力的端口` | `test/live-sync-service.test.mjs` |
| A-05 六面零泄露 + 阳性对照 | 通过 | `A-05 凭证边界扫描可运行且六面零命中、阳性对照命中`、`A-05 live 槽合成占位值在六面均不出现`、`A-05 阳性对照：同样的检索方法能命中凭证值（证明上面的零命中不是空转）` | `logs/scan-credential.log` |
| A-06 槽位不回退 | 通过 | `A-06 槽位不回退：live 槽缺失、sandbox 槽、legacy v1 profile 一律被拒`、`A-06 服务层读取的凭证值不进入返回结构` | `test/live-sync-service.test.mjs` |
| A-07 模式 / 账户隔离 | 通过 | `A-07 快照命名空间与请求不符时拒绝（不降级为查询失败）`、`A-07 端口抛出的命名空间越界原样重抛`、`A-07 非实盘命名空间的读取被拒绝` | `test/trade-live-sync.test.mjs` |
| A-08 新鲜度与来源 | 通过 | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed`、`A-08 最大数据年龄是固定常量，调用方不能放大` | 同上 |
| A-09 无法识别的仓位 | 通过 | `A-09 无法识别的仓位进入未知清单且不被丢弃`（归属缺失 / 数值不可解析 / 与成交不自洽三种触发，均进入 `unknowns` 且 `new_risk_reason_code=unknown_state_reconcile_required`） | 同上 |
| A-10 交叉对账 | 通过 | `A-10 交叉对账五条规则各自给出正确诊断标签`（`fill_without_order` / `order_fill_quantity_mismatch` / `position_quantity_mismatch` / `account_report_mismatch` / 归属缺失）；**新增** `A-10 (a) 委托集合含已终结（filled）委托及其成交 → 结论一致，不判 fill_without_order`（通过）、`A-10 (b) 委托集合缺失该已终结委托 → fill_without_order → 结论未知`（通过） | 同上 |
| A-11 新增风险保持关闭 | 通过 | `A-11 新增风险保持关闭（一致与未知两种结论）`；#61 既有断言（`src/trade/demo-sync.ts`、`test/trade-recovery.test.mjs` 用例 6）**零改动且全量仍绿** | `logs/npm-test.log` |
| A-12 零落库 | 通过 | `A-12 零落库：同步后六张表行数均不变且无审计事件`（`orders`/`fills`/`positions`/`ledger_entries`/`order_intents`/`audit_events` 逐表计数前后一致，均为 0 行） | `test/live-sync-service.test.mjs` |
| A-13 表述边界 | 通过 | `A-13 实盘相关运行时文案不含禁用词`；另由 `scan:live` 静态复核（禁用词命中 **0**、本票不创建任何定时器 / 后台写任务） | `logs/scan-live.log` |
| A-14 门禁与回归 | 通过 | §9 全部 8 条命令退出码 0；tests ≥ 919（实际 **947**）、fail 0；既有三扫描 0 违规；`evidence:marker` 五项 0 | `output/issue-65/logs/` |

附加：`端口异常按状态未知处理且不记录原始异常文本`（哨兵不进入结果）、`主进程脱敏日志不含账户号明文、金额与凭证`。

## 7. 证据等级标注

| 结论 | 等级 | 说明 |
| --- | --- | --- |
| 8 条命令退出码与计数、A-01…A-14 全部断言、白名单外零差异、单父链、工作树干净 | **直接证据** | 本机实跑输出（2b3eac2 后复跑），见 `output/issue-65/logs/` |
| 新用例能捕获退化（6 项负向验证 M1—M6，含裁定 1 要求的 M6） | **直接证据** | `logs/negative/` 记录「改了什么 → 哪条用例变红 → 还原后 947/947」；还原证明见 `negative-run.log` |
| 契约 v1.1 裁定 1「集合覆盖成交」已落实且被回归断言锁住 | **直接证据** | A-10 (a) 一致路径通过；M6（退回「只认活动委托」）使 A-10 (a) 立即变红 |
| 「落库会让保护路径把只读持仓当可操作仓位」 | **推断** | 依据契约 §3.4 与既有 `src/trade/protection.ts` 依本地持仓生成保护的实现路径推导，本票**未**构造该场景做端到端实测 |
| 真实 OKX 只读适配器、真实凭证读取、真实 Electron GUI / 打包应用的行为 | **未知** | 本票不含（见第 8 条） |

## 8. 未验证项

1. **真实 OKX 只读适配器未实现**：本票只交付端口 + 本地合成替身；真实连接、签名、限频、断线重连未做。
2. **真实凭证未读**：只使用既有 fixture 中的 `SYNTHETIC_ONLY_*` 合成占位值；未读取任何真实凭证文件，未联网。
3. **真实 Electron GUI 与打包应用未验证**：未启动 Electron 窗口、未跑 `build:app` / `smoke:app`（本票无界面、无 IPC 变更）。
4. **实盘落库链路未验证**：本票刻意不落库，落库方案待 #210 / T8 冻结后另判。
5. **多 worker / 并发场景未覆盖**：单 worker 口径，与 K 线服务无交互。

## 9. 负向验证（改了什么 → 哪条用例变红 → 还原后全绿）

| # | 改动 | 变红用例 | 还原后 | 日志 |
| --- | --- | --- | --- | --- |
| M1 | `persisted: false` → `persisted: true`（谎报已落库，命中 2 处） | `A-12 零落库…`、`A-02 四类只读同步结论一致且不落库`、`A-02 服务层跑通四类只读同步且结论一致`、`A-08 快照超龄…`、`主进程脱敏日志不含账户号明文、金额与凭证`（5 红 / 23 例中 5 fail） | 全绿 | `logs/negative/m1_persisted.log` |
| M2 | 去掉新鲜度判定（与 `Number.MAX_SAFE_INTEGER` 比较） | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed`（1 红 / 14 例中 1 fail） | 全绿 | `logs/negative/m2_freshness.log` |
| M3 | 反转持仓数量自洽判定 | `A-01`、`A-02`、`A-09`、`A-10`、`A-10 (a)`、`A-11`（6 红 / 14 例中 6 fail） | 全绿 | `logs/negative/m3_position.log` |
| M4 | 去掉「成交必须归属到本次委托集合」规则（`!ordersByClientId.has(...)` → 恒假） | `A-10 交叉对账五条规则各自给出正确诊断标签`、`A-10 (b) 委托集合缺失该已终结委托 → fill_without_order → 结论未知`（2 红 / 14 例中 2 fail） | 全绿 | `logs/negative/m4_fillrule.log` |
| M5 | 让 `scan:live` 跳过阳性对照（`controlHits = 0`） | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中`（1 红 / 5 例中 1 fail；扫描脚本自身亦退出码 1） | 全绿 | `logs/negative/m5_scanctl.log` |
| **M6（裁定 1 指定）** | **把委托状态集合改回「只认活动委托」**（`LIVE_ORDER_STATES` 6 态 → `new`/`open`/`partially_filled`，已终结委托判 `entity_not_recognized`） | **`A-10 (a) 委托集合含已终结（filled）委托及其成交 → 结论一致，不判 fill_without_order`**，以及 `A-01`、`A-02`、`A-09`、`A-10`、`A-11`（6 红 / 14 例中 6 fail） | 全绿 | `logs/negative/m6_activeonly.log` |

**还原方式与证明**：每例均从脚本开头保存的备份 `cp` 恢复（不是手工反向编辑）。最终还原后实测（`logs/negative/negative-run.log` 的 `RESTORED: proof` 段）：

```
$ git diff --stat
（空）
$ git diff | wc -c
0
$ shasum -a 256 apps/desktop/src/trade/live-sync.ts apps/desktop/scripts/scan-live-readonly-boundary.mjs
3aed398474336df6dd9218f9fc97fd7ba29e9878428c9f21609f46abe7ae0853  apps/desktop/src/trade/live-sync.ts
c3bd22f4b420173eaa49fb443a997c11bb2f9d411d9713b8ec2d175e144c349f  apps/desktop/scripts/scan-live-readonly-boundary.mjs
```

（与改动前记录的 sha256 逐字节一致）。还原后全量：`npm test` **947/947，fail 0，exit 0**（`logs/negative/restored-full.log`）。工作树最终**无任何临时改动**（`git status --porcelain` 0 行）。

v1 阶段的 M1—M5 原始记录按派单方要求**未删除**，保留为 `logs/negative/*.v1.log`；上表为 v1.1 返工提交（2b3eac2）后的复跑结果。

## 10. 契约歧义 / 越界需求 / 未决点（**我没有**自行拍板的部分）

1. ~~**契约 §3.7 规则 1 与 §3.9「活动委托只取未终结委托」的合流**~~ —— **已按裁定 1 返工完成**：端口方法 `queryActiveOrders` → `queryOrders`，类型 `LiveActiveOrder` → `LiveOrder`（`LIVE_ORDER_STATES` 含 `new`/`open`/`partially_filled`/`filled`/`canceled`/`rejected`，为本票自有常量，不引用 #61）；规则 1 改为按「本次委托集合是否覆盖成交」判定；诊断文案同步改为「本次委托集合」口径；替身数据集固定含「一笔活动委托（`partially_filled`）+ 一笔已终结委托（`filled`）」及其各自成交，持仓 0.6 / 手续费合计 / 保证金与权益同步自洽，使 A-02 一致路径真实覆盖该情形。两条回归断言 A-10 (a)(b) 均通过，M6 证明退化会被捕获。
2. **规则 5「账户报告与持仓 / 委托矛盾」的判定口径**（裁定 2 已采纳为本契约口径）：可复核的四条——① 权益为负；② 手续费为负；③ 持仓保证金合计 > 权益；④ 持仓保证金合计 + 委托集合未成交占用 > 权益（v1.1 下「委托集合」含已终结委托，已终结委托未成交占用恒为 0，判定行为不变）。
3. **规则 3「持仓数量与关联成交自洽」的适用范围**（**实现解释**）：按标的净买入 / 净卖出复算；`ownership='external'` 的仓位不由本账户成交解释，只报 `pending` 不做数量复算（`entity_not_recognized` 与否由 §3.9 的「归属明确」口径决定，我按「外部归属即明确」处理）。
4. **「请求 scope 本身不是实盘」的错误码**（契约未显式规定）：契约只规定「快照信封与请求不符 → `trade_scope_violation`」。我对「请求 scope 非 live」使用既有 `trade_invalid_argument`（§6.1 形态非法），**未新增任何错误码**；若需统一为 `trade_scope_violation`，属口径选择，请 ArchBot 裁定。
5. **对外 `reason_code` 在「一致但未 arm」时的取值**：§3.9 的 `new_risk_reason_code` 为两码联合类型且 `new_risk_allowed` 恒 `false`，故「一致」时取 `risk_trading_disarmed`（同步从不授予新增风险）。若需区分「一致且已 arm」，需契约补充第三种表达。
6. **`createLiveReadOnlyPort(profilePath, connect)` 这一装配入口的形状**：真实适配器不在本票范围，我以「调用方注入 `connect` 工厂、宿主层只负责按需取凭证并校验端口只读声明」的方式落地，避免凭空发明真实网络适配器。**这是接口形状的实现选择**，若 ArchBot 期望别的形状请指示。
7. **未越界事项确认**：无新增 IPC 通道、无新增领域错误码、无迁移、无写入口、无后台任务、无托管类表述、无 #61 改动、无共享抽象层、未读真实凭证、未联网、未 push / 未建 PR / 未合并。
8. **本次返工未改动的白名单文件**：裁定 1 允许改动的 `src/main/live-sync-service.ts`、`test/live-sync-credential-boundary.test.mjs`、`scripts/scan-live-readonly-boundary.mjs` **均未改动**（宿主层不引用端口方法名；六面扫描用例与该脚本已不含 `queryActiveOrders` 旧标识，实测 `grep` 0 命中，无需同步）。**未新增任何文件**，返工提交 `git diff --name-status` 全为 `M`。

---

### 附：文件清单（白名单核对）

新增（首交，8）：`src/trade/live-sync.ts`、`src/main/live-sync-service.ts`、`src/main/live-sync-fixture.ts`、`scripts/scan-live-readonly-boundary.mjs`、`test/trade-live-sync.test.mjs`、`test/live-sync-service.test.mjs`、`test/live-sync-credential-boundary.test.mjs`、`test/fixtures/live-readonly-account.json`。
改动（首交，3）：`src/trade/index.ts`（仅导出）、`package.json`（仅两个新脚本）、`scripts/scan-credential-boundary.mjs`（仅过期 slot 调用）。
返工改动（v1.1，6，无新增文件）：`src/trade/live-sync.ts`、`src/trade/index.ts`、`src/main/live-sync-fixture.ts`、`test/trade-live-sync.test.mjs`、`test/live-sync-service.test.mjs`、`test/fixtures/live-readonly-account.json`；另 `output/issue-65/**` 证据包更新。
