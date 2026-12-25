# #65 实现回报（BackendBot → 派单方）

口径来源：契约 v1 `/tmp/archbot-65-implementation-contract.md`（sha256 `5905d870bdb87258a18018151ef7dab585010ea9a9c0669449e8ff006cff8738`，313 行，行数与 sha256 实测一致）。
验收证据见同目录 `verification.md` 与 `logs/`。

---

## 1. 新 head / tree / 父（`git rev-parse` 实测）

| 项 | 值 |
| --- | --- |
| HEAD（报告文件提交前的链上末位） | `b3ad74639c39b30413375e41fada3924f6203e42` |
| tree | `d14dfe11215e4758522372f4df901600af39ecd6` |
| HEAD^ | `73fc2b92c78bd79600f0ceb4acacf6aab7ee2bef` |
| 基线（= `origin/main`） | `25f2b4a5e6e6a3148319b91f8d43b6116c1e2058` |

> 本文件（`IMPLEMENTATION-REPORT.md`）作为链上最后一次提交加入，故最终 HEAD 比上表多一位；最终链以 `git log --oneline 25f2b4a..HEAD` 为准（均为单父线性追加）。

## 2. 单父链与工作树干净证明

```
$ git log --oneline 25f2b4a..HEAD
b3ad746 chore(evidence): #65 typecheck 日志去掉末尾空行
73fc2b9 chore(evidence): #65 证据日志去除行尾空白
420013f docs(evidence): #65 验收证据包（REQ-G-06 六项齐全 + 负向验证记录）
0dd483b feat(desktop): #65 实盘账户只读同步（只读端口 + 交叉对账 + 风险闸门）

$ git log --format='%h parents=%p' 25f2b4a..HEAD
b3ad746 parents=73fc2b9
73fc2b9 parents=420013f
420013f parents=0dd483b
0dd483b parents=25f2b4a

$ git status --porcelain | wc -l
0
```

- 每个提交**单一父**，线性追加在基线之上：无 rebase / squash / 历史折叠 / 改基 / 换分支 / force push。
- 未 push、未建 PR、未合并；远端 `origin` 上不存在本分支。
- **`node_modules` 软链处置**（按派单方补充要求）：`apps/desktop/node_modules` 软链在验证期间存在（指向本机既有离线工具链），**验证结束后已删除**；全程提交只用**显式路径** `git add <具体文件>`，**从未**使用 `git add -A` / `git add .`；未误提交软链（`git status --porcelain` 为 0 行）。
- `git diff --check 25f2b4a HEAD` → **退出码 0**（无空白告警）。

## 3. 改动文件清单与逐文件行数（`git diff --stat 25f2b4a HEAD`）

实现与测试（14 项）：

| 文件 | 行数 | 性质 |
| --- | ---: | --- |
| `apps/desktop/src/trade/live-sync.ts` | +899 | 新增（领域层） |
| `apps/desktop/scripts/scan-live-readonly-boundary.mjs` | +281 | 新增（静态扫描） |
| `apps/desktop/test/trade-live-sync.test.mjs` | +390 | 新增（领域层用例） |
| `apps/desktop/test/live-sync-service.test.mjs` | +259 | 新增（宿主层用例） |
| `apps/desktop/test/live-sync-credential-boundary.test.mjs` | +125 | 新增（六面边界用例） |
| `apps/desktop/src/main/live-sync-fixture.ts` | +200 | 新增（合成替身） |
| `apps/desktop/src/main/live-sync-service.ts` | +146 | 新增（宿主层接线） |
| `apps/desktop/test/fixtures/live-readonly-account.json` | +69 | 新增（合成 fixture） |
| `apps/desktop/src/trade/index.ts` | +21 | 改动（**仅**新增 live-sync 导出） |
| `apps/desktop/package.json` | +2 | 改动（**仅**新增 `scan:credential`、`scan:live`） |
| `apps/desktop/scripts/scan-credential-boundary.mjs` | +1/-1 | 改动（`loadCredentialVault(profile)` → `(profile,'live')`） |

证据包（`output/issue-65/**`，16 项）：`verification.md` +152、`README.md` +8、`logs/`（8 条命令原始输出 + `logs/negative/` 5 项退化输出 + 还原后全量输出）。

合计：**27 files changed, 5615 insertions(+), 1 deletion(-)**。

## 4. 白名单外零 diff 实测

```
$ git diff --name-only 25f2b4a HEAD -- \
    apps/desktop/src/renderer apps/desktop/src/preload \
    apps/desktop/src/main/ipc-manifest.ts apps/desktop/src/main/host-ipc.ts \
    apps/desktop/src/trade/demo-sync.ts apps/desktop/src/main/demo-sync-service.ts \
    apps/desktop/src/main/demo-sync-fixture.ts apps/desktop/src/config \
    apps/desktop/src/storage apps/desktop/docs apps/desktop/test
apps/desktop/test/fixtures/live-readonly-account.json
apps/desktop/test/live-sync-credential-boundary.test.mjs
apps/desktop/test/live-sync-service.test.mjs
apps/desktop/test/trade-live-sync.test.mjs
```

- 上述 4 个文件**全部是白名单内新增**（§4「允许新增」）；**既有测试文件 0 差异**（`git diff --name-status` 全为 `A`，无 `M`）。
- `#61` 三文件：`git diff --stat` 输出 **0 行**。
- `src/trade/` 内：`git diff --name-only` 仅 `src/trade/index.ts`（白名单允许改动）与 `src/trade/live-sync.ts`（白名单新增），**其余既有模块 0 差异**（含 `errors.ts` / `modes.ts` / `repository.ts` / `protection.ts` / `intent-admission.ts` / `time-gate*.ts` / `manual-audit.ts`）。
- `src/renderer/**`、`src/preload/**`、`src/main/ipc-manifest.ts`、`src/main/host-ipc.ts`、`src/main/index.ts`、`src/main/trade-session.ts`、`src/config/**`、`src/storage/**`、`src/services/**`、`src/host/**`、`scripts/scan-ipc-boundary.mjs`、`scan-storage-boundary.mjs`、`scan-trade-boundary.mjs`、`marker-check.mjs`、`docs/**`、`AGENTS.md`、`contracts/**`、`services/**`、`.out-of-scope/**`、根 `README.md` / `GLOSSARY.md`：**全部 0 差异**。

## 5. §9 全部 8 条命令的真实退出码与计数

全部在 `apps/desktop/` 目录、`sandbox-exec -p '(version 1) (deny network*) (allow default)'` 禁网 profile 下执行；提交后又复跑一遍，结果一致。

| 命令 | 退出码 | 计数 |
| --- | ---: | --- |
| `npm run typecheck` | 0 | 无诊断 |
| `npm test` | 0 | tests **945** / pass **945** / fail **0** / skipped **0** / todo **0**（基线 919，新增 26） |
| `npm run scan:ipc` | 0 | **0 违规** |
| `npm run scan:storage` | 0 | **0 违规** |
| `npm run scan:trade` | 0 | **0 违规** |
| `npm run evidence:marker` | 0 | 五项含标记字符数：host:snapshot **0** / IPC(ipc_bad_args) **0** / IPC(ipc_forbidden) **0** / 主进程日志 **0** / 渲染进程 DOM 文本 **0** |
| `npm run scan:credential` | 0 | loaded **3/3**；六面 output hits：SQLite **0** / logger **0** / error **0** / diagnostics **0** / model-input **N/A（NOT APPLICABLE）**；config `process.env` **0**；renderer/preload 禁用引用 **0**；模型输入引用 **0**；DB 字节文件 1 个、已注册密钥扫描器命中 **0**、直接字节命中 **0**；**阳性对照 3/3** |
| `npm run scan:live` | 0 | 扫描文件 **6**；写接口标识命中 **0**；禁用词命中 **0**；`process.env` 命中 **0**；隔离违规 **0**；**阳性对照 7**（下单 / 撤单 / 改单 / 保护 / 意图 / 传输口 / 写端点各 1） |

原始输出：`output/issue-65/logs/*.log`。

## 6. A-01…A-14 逐条结果 + 对应用例名 + 证据路径

| 断言 | 结果 | 对应用例 | 证据 |
| --- | --- | --- | --- |
| A-01 只读端口零写能力 | 通过 | `A-01 只读端口在类型与运行期都没有写能力`（Proxy 包装后写方法访问计数恒 0；类型断言 `LIVE_READ_ONLY_PORT_IS_WRITE_FREE=true`） | `test/trade-live-sync.test.mjs`、`logs/npm-test.log` |
| A-02 四类只读同步 | 通过 | `A-02 四类只读同步结论一致且不落库`、`A-02 服务层跑通四类只读同步且结论一致`、`A-02 服务层可用注入的合成数据集与只读端口` | 同上 |
| A-03 静态零写扫描 | 通过 | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中`、`A-03 实盘模块与虚拟盘模块双向隔离（不互相 import）` | `logs/scan-live.log`、`test/live-sync-credential-boundary.test.mjs` |
| A-04 凭证按需与最小连接器 | 通过 | `A-04 默认路径不读取任何凭证文件`、`A-04 凭证按需取用：只交 okx 连接器，未知字段被拒`、`A-04 装配真实只读端口时按需读凭证，且拒绝带写能力的端口` | `test/live-sync-service.test.mjs` |
| A-05 六面零泄露 + 阳性对照 | 通过 | `A-05 凭证边界扫描可运行且六面零命中、阳性对照命中`、`A-05 live 槽合成占位值在六面均不出现`、`A-05 阳性对照：同样的检索方法能命中凭证值（证明上面的零命中不是空转）` | `logs/scan-credential.log` |
| A-06 槽位不回退 | 通过 | `A-06 槽位不回退：live 槽缺失、sandbox 槽、legacy v1 profile 一律被拒`、`A-06 服务层读取的凭证值不进入返回结构` | `test/live-sync-service.test.mjs` |
| A-07 模式 / 账户隔离 | 通过 | `A-07 快照命名空间与请求不符时拒绝（不降级为查询失败）`、`A-07 端口抛出的命名空间越界原样重抛`、`A-07 非实盘命名空间的读取被拒绝` | `test/trade-live-sync.test.mjs` |
| A-08 新鲜度与来源 | 通过 | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed`、`A-08 最大数据年龄是固定常量，调用方不能放大` | 同上 |
| A-09 无法识别的仓位 | 通过 | `A-09 无法识别的仓位进入未知清单且不被丢弃`（归属缺失 / 数值不可解析 / 与成交不自洽三种触发，均进入 `unknowns` 且 `new_risk_reason_code=unknown_state_reconcile_required`） | 同上 |
| A-10 交叉对账 | 通过 | `A-10 交叉对账五条规则各自给出正确诊断标签`（`fill_without_order` / `order_fill_quantity_mismatch` / `position_quantity_mismatch` / `account_report_mismatch` / 归属缺失） | 同上 |
| A-11 新增风险保持关闭 | 通过 | `A-11 新增风险保持关闭（一致与未知两种结论）`；#61 既有断言（`src/trade/demo-sync.ts`、`test/trade-recovery.test.mjs` 用例 6）**零改动且全量仍绿** | `logs/npm-test.log` |
| A-12 零落库 | 通过 | `A-12 零落库：同步后六张表行数均不变且无审计事件`（`orders`/`fills`/`positions`/`ledger_entries`/`order_intents`/`audit_events` 逐表计数前后一致，均为 0 行） | `test/live-sync-service.test.mjs` |
| A-13 表述边界 | 通过 | `A-13 实盘相关运行时文案不含禁用词`；另由 `scan:live` 静态复核（禁用词命中 **0**、本票不创建任何定时器 / 后台写任务） | `logs/scan-live.log` |
| A-14 门禁与回归 | 通过 | §9 全部 8 条命令退出码 0；tests ≥ 919（实际 945）、fail 0；既有三扫描 0 违规；`evidence:marker` 五项 0 | `output/issue-65/logs/` |

附加：`端口异常按状态未知处理且不记录原始异常文本`（哨兵不进入结果）、`主进程脱敏日志不含账户号明文、金额与凭证`。

## 7. 证据等级标注

| 结论 | 等级 | 说明 |
| --- | --- | --- |
| 8 条命令退出码与计数、A-01…A-14 全部断言、白名单外零差异、单父链、工作树干净 | **直接证据** | 本机实跑输出，见 `output/issue-65/logs/` |
| 新用例能捕获退化（5 项负向验证） | **直接证据** | `logs/negative/` 记录「改了什么 → 哪条用例变红 → 还原后 945/945」 |
| 「落库会让保护路径把只读持仓当可操作仓位」 | **推断** | 依据契约 §3.4 与既有 `src/trade/protection.ts` 依本地持仓生成保护的实现路径推导，本票**未**构造该场景做端到端实测 |
| 真实 OKX 只读适配器、真实凭证读取、真实 Electron GUI / 打包应用的行为 | **未知** | 本票不含（见第 8 条） |
| 契约 §3.9「活动委托只取未终结委托」与 §3.7 规则 1「成交必须归属到已知活动委托」的合流后果（已终结委托的成交会被判 `fill_without_order` → 结论 unknown） | **推断（契约直接推论）** | 见第 10 条 |

## 8. 未验证项

1. **真实 OKX 只读适配器未实现**：本票只交付端口 + 本地合成替身；真实连接、签名、限频、断线重连未做。
2. **真实凭证未读**：只使用既有 fixture 中的 `SYNTHETIC_ONLY_*` 合成占位值；未读取任何真实凭证文件，未联网。
3. **真实 Electron GUI 与打包应用未验证**：未启动 Electron 窗口、未跑 `build:app` / `smoke:app`（本票无界面、无 IPC 变更）。
4. **实盘落库链路未验证**：本票刻意不落库，落库方案待 #210 / T8 冻结后另判。
5. **多 worker / 并发场景未覆盖**：单 worker 口径，与 K 线服务无交互。

## 9. 负向验证（改了什么 → 哪条用例变红 → 还原后全绿）

| # | 改动 | 变红用例 | 还原后 | 日志 |
| --- | --- | --- | --- | --- |
| M1 | `persisted: false` → `persisted: true`（谎报已落库） | `A-12 零落库…`、`A-02 四类只读同步结论一致且不落库`、`A-02 服务层跑通四类只读同步且结论一致`、`A-08 快照超龄…`、`主进程脱敏日志不含账户号明文、金额与凭证`（5 红 / 21 例中 5 fail） | 全绿 | `logs/negative/m1_persisted.log` |
| M2 | 去掉新鲜度判定（与 `Number.MAX_SAFE_INTEGER` 比较） | `A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed`（1 红 / 12 例中 1 fail） | 全绿 | `logs/negative/m2_freshness.log` |
| M3 | 反转持仓数量自洽判定 | `A-09 无法识别的仓位…`、`A-10 交叉对账…`、`A-01`、`A-02`、`A-11`（5 红 / 12 例中 5 fail） | 全绿 | `logs/negative/m3_position.log` |
| M4 | 去掉「成交必须归属到已知活动委托」规则 | `A-10 交叉对账五条规则各自给出正确诊断标签`（1 红 / 12 例中 1 fail） | 全绿 | `logs/negative/m4_fillrule.log` |
| M5 | 让 `scan:live` 跳过阳性对照（`controlHits = 0`） | `A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中`（1 红 / 5 例中 1 fail；扫描脚本自身亦退出码 1） | 全绿 | `logs/negative/m5_scanctl.log` |

还原后全量：`npm test` **945/945，fail 0，exit 0**（`logs/negative/restored-full.log`）。工作树最终**无任何临时改动**（`git status --porcelain` 0 行）。

## 10. 契约歧义 / 越界需求 / 未决点（**我没有**自行拍板的部分）

1. **契约 §3.7 规则 1 与 §3.9「活动委托只取未终结委托」的合流**（**未自行改写**）：规则 1 要求「成交必须能关联到已知活动委托」，而活动委托只含未终结委托 —— 则**已终结委托的成交必然被判 `fill_without_order`**，整体结论 `unknown`。我按契约字面实现（活动委托只接受 `new`/`open`/`partially_filled`，出现终结态判 `entity_not_recognized`），并据此设计自洽替身（部分成交的活动委托 + 其成交），使 A-02 的「结论一致」可达。**若 ArchBot 的原意是「成交可归属到已知委托（含已终结）」，则 §3.7 规则表或 §3.9 的实体口径需修订**；我未擅自把已终结委托纳入活动委托。
2. **规则 5「账户报告与持仓 / 委托矛盾」的判定口径**（契约未给公式，**属实现解释，未改写条款**）：我实现为可复核的四条——权益为负、手续费为负、持仓保证金合计 > 权益、持仓保证金合计 + 活动委托未成交占用 > 权益。
3. **规则 3「持仓数量与关联成交自洽」的适用范围**（**实现解释**）：按标的净买入 / 净卖出复算；`ownership='external'` 的仓位不由本账户成交解释，只报 `pending` 不做数量复算（`entity_not_recognized` 与否由 §3.9 的「归属明确」口径决定，我按「外部归属即明确」处理）。
4. **「请求 scope 本身不是实盘」的错误码**（契约未显式规定）：契约只规定「快照信封与请求不符 → `trade_scope_violation`」。我对「请求 scope 非 live」使用既有 `trade_invalid_argument`（§6.1 形态非法），**未新增任何错误码**；若需统一为 `trade_scope_violation`，属口径选择，请 ArchBot 裁定。
5. **对外 `reason_code` 在「一致但未 arm」时的取值**：§3.9 的 `new_risk_reason_code` 为两码联合类型且 `new_risk_allowed` 恒 `false`，故「一致」时取 `risk_trading_disarmed`（同步从不授予新增风险）。若需区分「一致且已 arm」，需契约补充第三种表达。
6. **`createLiveReadOnlyPort(profilePath, connect)` 这一装配入口的形状**：真实适配器不在本票范围，我以「调用方注入 `connect` 工厂、宿主层只负责按需取凭证并校验端口只读声明」的方式落地，避免凭空发明真实网络适配器。**这是接口形状的实现选择**，若 ArchBot 期望别的形状请指示。
7. **未越界事项确认**：无新增 IPC 通道、无新增领域错误码、无迁移、无写入口、无后台任务、无托管类表述、无 #61 改动、无共享抽象层、未读真实凭证、未联网、未 push / 未建 PR / 未合并。

---

### 附：文件清单（白名单核对）

新增（8）：`src/trade/live-sync.ts`、`src/main/live-sync-service.ts`、`src/main/live-sync-fixture.ts`、`scripts/scan-live-readonly-boundary.mjs`、`test/trade-live-sync.test.mjs`、`test/live-sync-service.test.mjs`、`test/live-sync-credential-boundary.test.mjs`、`test/fixtures/live-readonly-account.json`、`output/issue-65/**`。
改动（3）：`src/trade/index.ts`（仅导出）、`package.json`（仅两个新脚本）、`scripts/scan-credential-boundary.mjs`（仅过期 slot 调用）。
