# #71 实现契约 v1.1 —— 唯一自动开仓所有者（REQ-T8-01）

> 状态：**v1.1（定稿，替代 v1）** · 作者：ArchBot（系统架构） · 日期：2026-12-27
> 基线：`origin/main` = `7158771f6c72162ff47c98d0b23b9b45bc39f98a`（#68 收口后），对象 `apps/desktop`
> 上游：PMBot #71 准入（`#71 comment 8119433359`）· 前置 #44/#60/#69 CLOSED；机制前身 #58（REQ-T4-04）已 CLOSED 且实现在 main
> v1.1 相对 v1 的变更：只订正 §5「复核判据」的基线表达——v1 字面写死 `7158771` 与其 docs 树对象，忽略了「本契约自身入档（`873b994` → `1a683bd`）会使切片基线前进一个 docs-only 提交」这一机制；v1.1 改为按**切片基线**表达（`<BASE>` = 契约入档后、派单时的 `origin/main`，本票为 `1a683bd`），OID 随基线更新、判据形式不变。**白名单、断言 OA-01…OA-10、门禁与顺序全部不变**；已冻结切片（`d15e3d9`）无需返工，按 `<BASE>` = `1a683bd` 判仍成立。
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.2、v1.3…），不就地编辑本版。

---

## §1 依据与基线（架构侧只读核对，已核实）

| 编号 | 事实 | 证据（main 7158771 实测） |
| :--- | :--- | :--- |
| F-1 | 所有者表已存在：迁移 v6 `auto_open_owner`，主键 `(mode, account_id)`，`owner CHECK IN ('none','strategy_a','strategy_b')`，外键 `trading_accounts`；up 只建表不写默认行；down 有「有行即回滚」守卫 | `apps/desktop/src/storage/migrations.ts:457-480` |
| F-2 | 领域存储 `AutoOpenOwnerStore`：`read()` 缺行返回 `null`；`resolve()` 缺行固定 `strategy_a`；`set()` 在单写事务内「幂等判定 → 读前值 → 切换前置校验 → UPSERT → `appendAuditEvent`」；切换被拒抛 `OwnerSwitchBlockedError`（`code='owner_switch_blocked'`，只给 `position/intent/order` 三计数，不改数据，不自动平仓/撤单/转移） | `apps/desktop/src/trade/auto-open-owner.ts:1-191`（`read` `:98`、`resolve` `:107`、`switchBlockers` `:116`、`set` `:144`） |
| F-3 | 两策略入口各自接闸：A 在时间门/同币占用/意图之前读 `owner.resolve()`，非 `strategy_a` 只出 `display_only`（`reason='auto_open_owner_not_strategy_a'`）；B 同构（非 `strategy_b` 出 `auto_open_owner_not_strategy_b`） | `strategy-a-entry.ts:138,157,176`；`strategy-b-entry.ts:214,234,260` |
| F-4 | 两入口构造即拒绝非沙盘：`scope.mode !== 'sandbox'` → `TradeError('trade_mode_not_executable')` | `strategy-a-entry.ts:146-149`；`strategy-b-entry.ts:223-226` |
| F-5 | **owner 判定无生产消费面**：`src/main`、`src/preload`、`src/renderer` 对 `AutoOpenOwner` / `auto_open_owner` **0 命中**（无 IPC 通道、无 UI 入口、无主进程装配）；`owner.set()` 生产调用点 0（只有测试调用） | `git grep -n 'AutoOpenOwner\|auto_open_owner' -- apps/desktop/src/main apps/desktop/src/preload apps/desktop/src/renderer` = 0 |
| F-6 | live/demo 写入口已拒绝：`trade-session` 的 `submitIntent` / `cancelIntent` / `closePosition` / `appendForceExitAudit` 对非 sandbox 抛 `trade_mode_not_executable` | `test/trade-issue-63.test.mjs:286-294`（既有断言，不改） |
| F-7 | live 侧 `new_risk_allowed` 恒 false：视图类型级 `readonly new_risk_allowed: false`；健康服务所有结果（含读失败 `readFailureSync`）均置 false | `src/main/live-health-view.ts:50`；`src/main/live-health-service.ts:165` |
| F-8 | 既有断言覆盖（#58）：store 缺省/显式/跨账户/切换拒绝/审计幂等；A 入口 owner 闸（缺省不变、非 A 只展示）；B 入口 owner 闸（缺省 A 零写入、非 B 连续两笔零写入、close 后切换） | `test/trade-auto-open-owner.test.mjs:107,122,146,243`；`test/trade-strategy-a-entry.test.mjs:566,616`；`test/trade-strategy-b-entry.test.mjs:275,472` |
| F-9 | 既有门禁：`scan:trade`=`scripts/scan-trade-boundary.mjs`（扫 `src/trade`：禁 Node/Electron/网络/交易所下单端点、依赖方向、数值纪律）；另有 `scan:ipc`/`scan:storage`/`scan:credential`/`scan:live`/`scan:safety`/`scan:compat`/`scan:health`/`evidence:marker`/`drill:live-health`/`drill:live-safety`/`scan:recovery`/`drill:recovery`/`build` | `apps/desktop/package.json` scripts |
| F-10 | IPC 通道清单 13 条，`LiveHealthView` 11 字段（#68 v1.5 证据，V-06 静态断言） | `src/main/ipc-manifest.ts`；`test/renderer-live-health.test.mjs`（#68） |
| F-11 | 测试计数基线：`npm test` = **1164 tests**（#68 收口时实测） | 本契约 §9 |

---

## §2 范围与不做

**做**：为一个**零产品代码**的验收切片——新增一个测试文件与 `output/issue-71/**` 证据包，把 T8 语境下「唯一自动开仓所有者」的可观察验收（OA-01…OA-10）钉死，并把「未来 live/托管入场必须复用同一真值源」写成契约前置条件。

**不做（硬边界）**：
1. 不改 `apps/desktop/src/**` 任何文件（含 `auto-open-owner.ts`、两入口、`trade-session`、`live-health-*`）；发现缺陷只**停并回报**，不自行修（见 §3-A1 与 §10）；
2. 不改既有测试文件、既有扫描脚本、`package.json`（不新增 script）；
3. 不新增 IPC 通道、错误码、数据表、迁移、阈值常量；不改 `auto_open_owner` 表结构与审计 action；
4. 不做 UI（owner 切换入口不在本票，见 §12 Q-71-1）；不接真实 OKX、不读真实凭证、不授予实盘权限、不纳入 AI；
5. 不改 `docs/**`、`contracts/**`、根《交易系统技术实现方案.md`。

---

## §3 四项裁定（PMBot 四问）与被否方案

**A1 交付形态 → 甲（窄切片），但收敛为「测试 + 证据 only」（零产品代码）。**
- 理由：#58 的机制已在 main（F-1…F-4），本票增量只剩（i）T8 语境的可观察验收、（ii）live 侧边界的自动化证明、（iii）把「live 入场必须复用同一 owner」前置条件钉住。三者都可用测试与静态断言完成，不需要产品改动；改动产品会带来无需求支撑的行为变更风险。
- 被否 **乙（只用 #58 既有证据结票）**：T8 语境（live 永不授予新增风险、无入场路径、复用前置条件）没有书面与自动化闭合，done-means「实现经独立复核」无对象。
- 被否 **丙（转 blocked 等 #72/#74 落地）**：现有机制已能客观验收 T8 当前阶段；空转会让 #72/#74/#224 失去可引用的前置条件，反而放大返工。
- **例外通道**：若断言暴露产品缺陷（例如 owner 闸位置错误、幂等缺口），实现者**停并回报契约冲突**；我据实出 v1.1（扩范围或另开票），不在本次切片内自行修。

**A2 live 侧断言表达 → 「live scope 下 owner 概念不可达（无入场装配点）」足够，并补两条负向。**
- 采纳你的前者：`src/main`/`preload`/`renderer` 对 owner 与入场类 0 引用（F-5），manifest 通道数不变（F-10）。
- 补负向 1（构造期）：以 live scope 构造 `StrategyAEntry` / `StrategyBEntry` 抛 `trade_mode_not_executable`，且库表零变化（不建意图、不写审计、不动账本）。
- 补负向 2（调用期）：live/demo 会话写入口 `submitIntent`/`cancelIntent`/`closePosition`/`appendForceExitAudit` 仍 `trade_mode_not_executable`、零写（复用 #63 既有断言的同口径，复跑而非改它）。
- 被否「为 live 造合成 scope 行做 owner 解析测试并作为阻断项」：live 无入场入口时，解析只证明数据面事实，不构成 REQ-T8-01 的阻断面。**可作为非阻断观察测试**（若实现者愿意，一段即可），不判阻断。

**A3 「新入场入口必须复用 AutoOpenOwnerStore」→ 本票契约写死，并由 PMBot 在 #72/#74/#224 各记一条引用。**
- 写死内容见 §6「前置条件」：未来任何 live / 托管入场路径对「是否可提 `increase_risk`」的判定**只能**来自 `AutoOpenOwnerStore.resolve()`（真值源 = `auto_open_owner` 表）；不得复制判定、不得另建 owner 表或第二套策略所有者概念。
- 引用方式：PMBot 在 #72/#74/#224 各写一行「复用 #71 契约 §6 前置条件」，不重复贴全文（一处定义、多处以引用）。

**A4 白名单与门禁 → 复用既有，不新增脚本，也不改既有扫描。**
- 「单一真值源」的静态守卫**放在新测试文件内**（fs 扫描 `apps/desktop/src`：`auto_open_owner` / `AutoOpenOwnerStore` 的出现面只允许 F-1…F-4 所列文件 + `src/trade/index.ts` 导出；出现其它文件或第二张 owner 表 → 失败）。理由：进 `npm test` 即被门禁覆盖，不动共享扫描器、不给既有脚本加规则风险。

---

## §4 口径（本票必须成立的语义）

- **取值与解析**：owner ∈ `none` / `strategy_a` / `strategy_b`；缺行 `resolve()` 固定 `strategy_a` 且**不写默认行**（`read()` 仍 `null`，表行数不变）；`read()` 返回已持久化值或 `null`，不返回解析值。
- **切换前置校验**：切换前统计同 scope 内未终结占用 = 持仓（`ownership='strategy'` 且 `state<>'closed'`）+ 未终态意图 + 未决订单（`new/open/partially_filled`）；任一 > 0 → 拒绝（只给三计数），**不改任何数据**、不自动平仓/撤单/转移。
- **切换成功**：写表 + **恰一条** `config.change` 审计（见 §7）；同 `request_id` 同结果幂等返回；同 `request_id` 不同结果 `trade_duplicate_id`。
- **切换被拒后的重试**：拒时无审计行，重试会重新做前置校验；**不因重试放宽**（占用仍在就仍拒绝），也不产生任何写。
- **owner=none**：两入口均只出 `display_only`（A 入口 `reason='auto_open_owner_not_strategy_a'`、B 入口 `'auto_open_owner_not_strategy_b'`），零意图、零订单、零成交、零账本、零风控状态变更，回执 `reason_code` 为 `null`（展示原因不落领域码）。减仓/平仓/撤单**不受 owner 判定影响**（owner 只在两入口的 `increase_risk` 闸上读取）。
- **live 语义**：live 侧无入场装配（F-4/F-5）；任何以 live scope 构造入场类 → `trade_mode_not_executable`，零写；live/demo 会话写入口同码拒绝（F-6）；`new_risk_allowed` 恒 false（F-7）。本票**不新增**任何可写通道、不新增错误码；**不得**把域内拒绝包装成 `ipc_internal`（后者仅表示宿主内部失败）。

---

## §5 写入白名单（零产品代码切片）

**只允许两类新增**：
1. `apps/desktop/test/trade-issue-71-auto-open-owner-live.test.mjs`（新增，唯一代码文件）
2. `output/issue-71/**`（证据：README、断言矩阵、门禁日志）

**禁区（0 diff）**：`apps/desktop/src/**`、`apps/desktop/scripts/**`、`apps/desktop/package.json`、既有 `apps/desktop/test/**`（除上面新文件）、`docs/**`、`contracts/**`、根《交易系统技术实现方案.md`、`.env*` 与任何凭证文件。

**复核判据**（以**切片基线** `<BASE>` 表达：`<BASE>` = 本契约入档后、派单时的 `origin/main`；本票为 `1a683bd`，因其含本契约文件而晚于 §1 核对基线 `7158771`，两者 docs 树不同属预期）：
- `git diff --name-status <BASE>..HEAD` 只出现上述两类路径（本票实测 18 个新增、0 删除、0 重命名）；
- `git diff --stat <BASE>..HEAD -- apps/desktop/src apps/desktop/scripts apps/desktop/package.json` 为空；
- `git rev-parse HEAD:docs` = `git rev-parse <BASE>:docs`（本票 `<BASE>=1a683bd`，实测 `3901dbad…2822`；契约后续再入档时 OID 随基线更新，判据形式不变）；
- 既有扫描脚本 0 diff；`git grep -c` 既有 owner 命中集合（F-5、F-8 所列）保持。
- 注意：**不得**把 §1 核对基线（`7158771`）当作 `<BASE>` 判切片；切片从契约入档后的 main 起分支。

---

## §6 接口与错误语义（零新增）+ 前置条件

**不新增接口**；以下既有签名即本票口径（引用，不改）：

```ts
// src/trade/auto-open-owner.ts（既有，不改）
export const AUTO_OPEN_OWNERS = ['none', 'strategy_a', 'strategy_b'] as const;
export const DEFAULT_AUTO_OPEN_OWNER = 'strategy_a';
export class OwnerSwitchBlockedError extends Error { readonly code = 'owner_switch_blocked'; readonly detail: { position_count: number; intent_count: number; order_count: number }; }
export class AutoOpenOwnerStore {
  read(): AutoOpenOwner | null;
  resolve(): AutoOpenOwner;
  switchBlockers(): AutoOpenOwnerSwitchBlockers;
  set(owner: AutoOpenOwner, options: { actor: string; request_id: string; occurred_at: string }): AutoOpenOwner;
}
```

**错误语义**：既有领域码集合不变——`trade_invalid_argument`（非法取值/空主体）、`trade_duplicate_id`（同 request_id 不同结果）、`trade_mode_not_executable`（非 sandbox 构造/写入口）；本地 `owner_switch_blocked` 只作可判别细节，不落 `reason_code`、不入稳定领域码联合。

**前置条件（对所有后续 live / 托管入场票：#72、#74、#224 及之后）**：
1. 「是否允许提交 `increase_risk`」的判定**只能**来自 `AutoOpenOwnerStore.resolve()`，真值源唯一 = `auto_open_owner` 表（§1 F-1）；
2. 不得复制 owner 判定、不得另建 owner 表 / 第二套「策略所有者」概念、不得在 live 侧新增可绕过的旁路；
3. 新增入场路径必须同时满足：owner 闸在时间门/占用/写接口之前、非所有者零写、live 语义按既有 `trade_mode_not_executable` 与 `new_risk_allowed=false` 口径；
4. 任一后续票若拟改动真值源或判定位置 → 属契约变更，须先回 ArchBot 出新版本。

---

## §7 审计口径（沿用 #58，不改）

- 切换成功：`action='config.change'`，`entity_type='auto_open_owner'`，`entity_id=<新 owner 值>`，`before_state={"owner":<旧解析值>}`，`after_state={"owner":<新值>}`，`payload='{}'`，`reason_code=null`，`event_id='evt_auto_open_owner_<request_id>'`；
- 幂等以 `findAuditEventByRequest(scope, request_id, 'config.change', 'auto_open_owner')` 为准；
- 本票不新增 `action`、不写任何新表；展示回执（`display_only`）不写 `audit_events` 之外的新结构（沿用既有回执表）；
- 证据与日志不得含账户号明文、凭证值；测试用合成 account id。

---

## §8 断言清单（OA-01…OA-10，可观察）

| 编号 | 断言 | 观察点 |
| :--- | :--- | :--- |
| OA-01 | 同 `(mode, account_id)` 至多一行且 owner 值域受限：直接插入第二行/非法值被约束拒绝 | 表约束（SQLite 错误）+ 行数 |
| OA-02 | 缺行解析固定 `strategy_a` 且不写默认行：连续 `resolve()` 后 `SELECT COUNT(*)` 仍 0 | 行数计数 |
| OA-03 | `owner='none'`：两入口均 `display_only`（各自 `reason` 正确），零意图/订单/成交/账本/风控变更，回执 `reason_code=null`；**同 scope 下减仓/平仓/撤单仍成功**（沙盘手工路径） | 计数 + 手工路径结果 |
| OA-04 | 非所有者：A 入口遇 `strategy_b`、B 入口遇 `strategy_a` 均零意图/订单/账本，`reason` 不落 `reason_code` | 计数 + 回执 |
| OA-05 | 未终结占用（持仓 / 未终态意图 / 未决订单，各自单独构造）→ 切换拒绝：`owner_switch_blocked` 仅计数、owner 行与 `audit_events` 均不变、无自动平仓/撤单/转移；清理后同请求可成功 | 行数 + 审计数 |
| OA-06 | 切换成功恰一条 `config.change`（字段逐项见 §7）；同 `request_id` 同结果幂等；不同结果 `trade_duplicate_id` | 审计行 |
| OA-07 | live 侧不可达：以 live scope 构造 `StrategyAEntry` / `StrategyBEntry` 抛 `trade_mode_not_executable` 且库表零变化；live/demo 会话写入口同码零写（复跑 #63 口径） | 抛出 + 计数 |
| OA-08 | live 无新增通道/装配：`src/main`/`preload`/`renderer` 对 owner 与入场类 0 引用；IPC 通道数 13 且无 owner 通道（静态） | 静态扫描 + `scan:ipc` |
| OA-09 | 单一真值源（静态）：`auto_open_owner` / `AutoOpenOwnerStore` 出现面只允许 §1 F-1…F-4 文件 + `src/trade/index.ts` 导出 + 测试/证据；无第二张 owner 表、无其它文件读取 owner 表 | 文件集合断言 |
| OA-10 | 边界：`scan:credential` / `scan:live` / `scan:safety` / `scan:compat` / `scan:health` / `scan:trade` / `scan:ipc` 全 0；`apps/desktop/src` 0 diff（零产品代码） | 门禁 + diff |

**说明**：OA-03 的「减仓/平仓/撤单不受影响」以沙盘手工路径（`ManualDesk`/`trade-session` 既有能力）实测，不新增产品接口；OA-07 的 live 写入口为复跑既有断言同口径，不改既有测试文件。

---

## §9 门禁与证据

**十三项门禁全绿（真实退出码，禁管道吞码）**：
`npm run typecheck` · `npm test` · `npm run scan:credential` · `npm run scan:live` · `npm run scan:safety` · `npm run scan:compat` · `npm run scan:health` · `npm run evidence:marker` · `npm run drill:live-health` · `npm run drill:live-safety` · `npm run scan:recovery` · `npm run drill:recovery` · `npm run build`。

**不新增门禁脚本**；测试内静态守卫（OA-08/OA-09）随 `npm test` 生效。

**证据**：`output/issue-71/` 存 README（现状引用 + 断言映射）、断言矩阵、十三门禁日志；证据不含凭证与账户号明文。**测试计数**：不写死总数，以实测为准（基线 1164）；新增用例数由实现者在首日登记，契约不认「约等于」。

---

## §10 分流、顺序、回交

- **单切片 → BackendBot**（非界面；本票无界面部分）。分支从 `origin/main` 7158771 起，命名 `zengyufei/trade-keel-71-owner-live-tests`（或既有惯例），父 7158771。
- 流程：实现（测试 + 证据）+ 自跑门禁 → 回交 head/tree/父链/提交数/门禁真实读数 → **ArchBot 复核冻结** → **ReviewBot 独立复核**（OA-01…OA-10，含 OA-09 静态与 OA-07 构造期负向）→ **PMBot 推送/PR/全量复跑/请 owner 授权** → merge commit 合入 → 删远端分支。
- 若断言暴露产品缺陷：**停并回报**（§3-A1 例外通道），不自行改 `src/**`；我出新版本或另开票。

---

## §11 回滚与兼容

- **无数据迁移**（不新增/不改表）；**无协议变化**（通道、错误码、审计 action 均不变）。
- 回滚 = revert 本票提交（只含测试与证据），产品行为零变化。
- 兼容：owner 语义与 #58 完全一致；本票不改变任何既有行为，仅在 T8 语境下加验收与前置条件。

---

## §12 待决与已知限制

- **Q-71-1（待 owner/PM）**：owner 切换目前**无生产入口**（无 IPC 通道、无 UI、`set()` 生产调用点 0，F-5）。本票不提供入口；入口由哪个票提供、是否需要界面，留给后续（若做界面，按分流交界面实现并新出契约）。
- **Q-71-2**：`auto_open_owner` 表可为 live scope 建行，但 live 无消费方；任何呈现不得暗示「live 自动开仓已启用」。
- **L-71-1（已知限制）**：live 侧「唯一所有者」在本票阶段为**空成立**（无入场入口）；进入 #72/#74/#224 后须由那些票的断言闭合（§6 前置条件）。
- **L-71-2（未验证）**：AI 路径、真实适配器、跨重启与事件丢失不在本票（后者归 #233）；L-1/L-3 等 #68 未验证项不重复登记。

---

## §13 版本与冻结

- 本文件为 **v1.1** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算，公布后不再编辑；修订出新版本号）。
- 版本历史：v1（186 行 / 19012 字节 / `1dd4f4c0…4647`：四项裁定 A1 甲（测试+证据零产品代码）/A2 前者+两条负向/A3 本票写死+三票引用/A4 复用门禁；OA-01…OA-10；白名单仅新增测试与 `output/issue-71/**`）→ v1.1（本版：§5 复核判据改为按切片基线 `<BASE>` 表达，订正 v1 的陈旧 OID 写法；其余不变）。
- 版本号规则：v1.2、v1.3… 每次口径变化（裁定、断言、边界、顺序）出一版；实现者遇到未覆盖冲突必须停并回报，不得自行解释。
