# #224 实现契约 v1.1 —— 托管启停入口与状态机（REQ-T8-02 / REQ-T8-04 / REQ-T8-05 业务入口）

> 状态：**v1.1（定稿，替代 v1）** · 作者：ArchBot（系统架构） · 日期：2026-12-28
> 核对基线：`origin/main` = `09fd3a989be12ee323b7dc292d00899341587974`（v1 入档后；#71/#72/#74 全 CLOSED）· 对象 `apps/desktop`
> 上游：PMBot #224 准入（`#224 comment 8135603963`）· owner 2026-12-28 入口形态裁定 = **乙（主进程服务入口 + 状态机，零 IPC/UI）**（item 381 event `e5274`）· 前置 #71 / #72 / #74 / #68 / #39 均已落地
> v1.1 相对 v1 的变更（**消除实现回交中暴露的三处口径与现状不符**）：①启用前置的「配置 strategy」改为经 `ManagedConfigStore.read()` **直读当前配置行**（不读审计窗口；`listAuditEvents` 上限 1000 会滑窗误拒）；②DI 中 `owner` 改为结构端口 `ManagedOwnerResolver`、并新增 `db`（#71 静态守卫禁止 `src` 内出现 `auto_open_owner` / `AutoOpenOwnerStore` 字面量，契约原文的类名依赖不可落地）；③写死启用校验顺序与「确认已消费」的拒绝原因——**consumed 一律 `managed_confirmation_unavailable`**（与 #72 `consume` 同因），EN-02 / EN-07 措辞随之修正，避免两断言互斥。其余口径、断言编号与计数不变。
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.2、v1.3…），不就地编辑本版。

---

## §1 目标与范围

在既有 #71（唯一所有者）/ #72（托管配置与二次确认）/ #74（停机、人工急停与恢复）之上，定义**托管启停入口与状态机**：谁、在什么前置下可以启用托管；启用/停用/急停如何落到既有写路径；任一时刻状态唯一、转换显式、拒绝 fail-closed 且零写。

本票交付：
1. 领域纯模块 `managed-hosting.ts`：五态状态机（取值、转换表、拒绝原因）。
2. 主进程服务 `managed-hosting-service.ts`：`enable` / `disable` / `estop` / `halt` / `resume` 五个入口，编排 #72 的配置与确认、#71 的所有者判定、#74 的停机/恢复口径，写本票自己的**状态转换审计**。
3. 审计挂点清单 `output/issue-224/audit-hooks.md`（供 #210 消费）。
4. 验收断言 ST-01…ST-06、EN-01…EN-10、HL-01…HL-09、AU-01…AU-05 与证据包。

**不做**：IPC / preload / renderer / 界面；新表 / 新列 / 新迁移；新审计 action；`reason_code` 新领域码；真实凭证与任何交易所写接口（`DisabledExchangeTransport`）；重启/升级语义（归 #76）；显式退出与未知撤单（归 #77）；看门狗（归 #233）；审计字段口径本身（归 #210）。

---

## §2 硬边界（owner 裁定，不得放宽）

1. `src/main/ipc-manifest.ts`、`src/main/host-ipc.ts`、`src/preload/**`、`src/renderer/**` **零 diff**；IPC 仍 13 通道（`test/ipc-manifest.test.mjs:40` 锁死）。
2. 入口只在主进程内可达：导出服务类 + 状态机；**不**设计成「界面稍后接」的可变接口，不预留通道名。
3. 不授予真实下单能力：`TradingArmGate.arm()` 在本票入口中**不调用**（见 §4 A2）；live 视图 `new_risk_allowed` 恒 `false` 的既有事实与测试不得回归。
4. 审计不新增 action：只写既有六值之一；`reason_code` 只用既有码；不写新表。

---

## §3 现状事实（直接证据，HEAD `c0eea96`）

| # | 事实 | 出处 |
| :--- | :--- | :--- |
| F-1 | `ManagedConfigService.validateEnablement(scope, at)` 只读返回 `{config_complete, missing[], confirmation_valid, confirmation_reason}`；`consume(ctx)` 为**原子消费**（`ok:true/false`，代码注释即「供 #224 启用」） | `src/main/managed-config-service.ts:237`、`:438` |
| F-2 | 七字段 = `account / mode / strategy / whitelist / budget / leverage / on_disconnect`，缺项只报字段名 | `src/trade/managed-config.ts:17-25` |
| F-3 | `AutoOpenOwnerStore.resolve()`：缺行固定 `strategy_a`，`none` 表示暂停自动开仓 | `src/trade/auto-open-owner.ts:107` |
| F-4 | `LiveManagedHaltService.applyHalt({trigger:'assess'\|'manual_estop'})` 幂等；`manual_estop` 且闸门已关时零 IO 零审计（MH-04）；`resume()` 三段校验、成功即 `arm` | `src/main/live-managed-halt-service.ts:339`、`:365-378`、`:393` |
| F-5 | `TradingArmGate` 默认 `armed=false`，只有显式 `arm()` 置一；`src/main/**` 对 `.arm()` 调用数为 0 | `src/trade/recovery.ts:749`；`grep -rn '\.arm()' src/main` = 0 |
| F-6 | 审计 `action` 无库级约束，六值属文档纪律；`entity_type` 无枚举约束；`host.toggle` + 非闸门 `payload.kind` 已有先例（`kind:'lifecycle'`，`entity_type='trading_arm_gate'`） | `src/storage/migrations.ts:68-80`；`src/main/live-recovery-service.ts:117`；`docs/architecture/t2-execution-contract.md:268` |
| F-7 | `managed_config` 无 `enabled` 列；#72 后迁移已到 v8，`LATEST_SCHEMA_VERSION` 以代码为准；本票不改 | `src/storage/migrations.ts:516-528` |
| F-8 | #72 `consume` 幂等：同 `request_id` 已有消费行 → `ok:false` 且零新增审计；审计写失败整事务回滚 | `src/main/managed-config-service.ts:466-497` |
| F-9 | `LiveHaltControl.propose/commit`；`isReconcileSuccess(health)` 是恢复唯一健康判据 | `src/trade/live-safety.ts:211,258`；`src/main/live-managed-halt-service.ts:422` |
| F-10 | 测试一律 `import '../dist/...'`，全量门禁含 `build`（`npm test` = build + node --test + 三扫描） | `test/trade-issue-74-managed-halt.test.mjs:14-25`；`package.json:9-11` |
| F-11 | `ManagedConfigStore.read()` 返回**当前配置行**（含 `strategy`），缺行返回 `null`；类已由 `trade/index.ts` 导出 | `src/trade/managed-config-store.ts:84-102`；`src/trade/index.ts:743` |
| F-12 | #71 静态守卫：`src` 目录内**任何文件**出现整词 `auto_open_owner` 或 `AutoOpenOwnerStore` 即违约（`src/main/**` 零引用是既有冻结约束） | `test/trade-issue-71-*.test.mjs:332-336`（token 定义与全 src 扫描） |
| F-13 | #72 单一真值源守卫：`src` 内提到 `managed_config` / `managed_config_confirmation` 且**同一行含 SQL 关键字**即违约（仅 store 与 migrations 豁免）；只调用 store API 不触守卫 | `test/trade-issue-72-*.test.mjs:714-742` |

---

## §4 架构裁定（A–E）

### A1 状态不落库——进程内，重启即「未启用」

状态由服务实例持有（按 `(mode, account_id)` 绑定），**不新增表 / 列 / 迁移**，`LATEST_SCHEMA_VERSION` 不变。重启后默认 `disabled`，天然满足验收 6，且与 #76 的边界一致（#76 消费本状态机，不定义第二套重新启用判据）。

- 被否：在 `risk_state` 新增 `managed_enabled` 旗标，或新表 `managed_hosting`。代价：新迁移 v9（含 down 守卫）、与 #67/#74 旗标语义混用（旗标是「风险停机证据」，不是「托管意图」）、跨重启持久化会把 #76 的重启/升级验收提前并在本票无法验证、回滚需删列（SQLite 复杂）。**代价大于收益，否。**

### A2 启用 **不 arm 闸门**（本票裁定，owner 边界内）

`enable` 成功后闸门仍 `armed=false`；`armed` 只由 #67/#74 的恢复路径在满足对账/保护/旗标前置后置一。

- 依据：owner 硬边界 3「不授予真实下单能力」；A-04 只保证 `armed=false` 时新增风险被拒（`docs/architecture/issue-68-implementation-contract.md:217`）；live 侧本无入场装配（#71 F-4/F-5，`new_risk_allowed` 恒 false），arm 无收益；#224 的启用前置四项**不含**对账/保护证据，若在此 arm 即绕过 #68 恢复闭环。
- 后果：无 #67/#74 恢复动作时闸门恒关，`disable`/`estop` 走 #74 时按其 MH-04 零审计零撤单；因此本服务**自写状态转换审计**，以保证「真实业务入口」在 #210 有行可审。
- 被否：启用即 `arm()`。代价：绕过 #68 恢复闭环（未知持仓/未覆盖持仓下置一）、与 owner 边界 3 相冲。若 owner 后要求，须新版本并补「对账/保护前置」。

### A3 「停用」与「人工急停」共用 #74 `manual_estop` 口径，以意图区分

`disable`（计划停用）与 `estop`（人工急停）都调用 `LiveManagedHaltService.applyHalt({trigger:'manual_estop'})`：同一停机口径（闸门 armed 时 disarm、撤入场单、写 `managed_halt` 审计）、同一幂等（同 `request_id` 不重复落库）。两者由本服务的转换审计 `payload.kind`（`managed_hosting_disable` / `managed_hosting_estop`）与目标状态（`stopped` / `estop`）区分，供 #210 归类。

- 被否：停用改用 #67 `toggleHalt(disengage)`。代价：不撤入场单、需 report/protection 证据（重）、审计 `kind='manual_halt'` 与 #74 口径并列两套语义。否。

### A4 启用前置四项 + 所有者冲突判据

`enable` 在**零写校验阶段**（`#72 validateEnablement` + `#71 resolve()` + 状态判定）逐项判定，任一不满足即拒绝、零写：
1. `config_complete === true`（七字段完整，`missing` 只给字段名）；缺 → `managed_config_incomplete`。
2. `confirmation_valid === true`（未过期、未消费、digest 与当前配置一致；原因沿用 #72 `confirmation_reason` 五值）；否 → `managed_confirmation_invalid`。
3. 所有者判定：`owner.resolve()` 与**当前配置 strategy** 一致且 ≠ `'none'`；否则 → `managed_owner_conflict`。**不另建第二套判定**。当前配置经 `new ManagedConfigStore(db, scope).read()` 直读（只读，不经 `listAuditEvents` 窗口；缺行亦按冲突拒绝，fail-closed）。
4. 当前状态必须 `disabled`；否则 → `managed_hosting_state_conflict`。
校验全部通过后才进入写段：`#72 consume`（原子消费，写消费审计）→ 本服务转换行 → 置 `enabled`。

- 被否：自建 owner 比较表/读 `auto_open_owner` 裸 SQL。违 #71「唯一判定」纪律。否。

### B 服务落点与依赖注入

- 纯模块：`apps/desktop/src/trade/managed-hosting.ts`（零 IO，只 import 同目录相对模块）。
- 编排：`apps/desktop/src/main/managed-hosting-service.ts`。

```ts
/** #71 唯一所有者判定端口（结构类型；不引用其类名/表名，见 F-12）。 */
export interface ManagedOwnerResolver {
  resolve(): 'none' | 'strategy_a' | 'strategy_b';
}

export interface ManagedHostingServiceOptions {
  readonly repository: TradeRepository;      // 审计读写 + 来源；scope 绑定 live
  readonly db: TradeTransactionalPort;       // 供 ManagedConfigStore 直读当前配置（只读）
  readonly config: ManagedConfigService;     // #72：validateEnablement / consume
  readonly halt: LiveManagedHaltService;     // #74：applyHalt / resume
  readonly owner: ManagedOwnerResolver;      // #71 的 resolve()，装配层传真实 store
  readonly gate: TradingArmGate;             // 只读 isArmed；本票不 arm
  readonly now: () => string;                // 事件时刻，测试注入
}
```

`db` 只用于构造 `ManagedConfigStore`（`read()` 取 `strategy`），本服务**不写任何 SQL、不直读 `managed_config` 表名**（F-13 守卫）。

测试直接构造服务（`import '../dist/...'`，本地临时 SQLite + 测试替身端口），不经 IPC；生产装配留给后续接线票（与 #72/#74 现状一致：三服务当前均零生产构造）。

### C 分层与 #74 同形

纯模块负责「表 + 判定 + 允许/拒绝」，服务负责「读前置 → 调既有服务 → 一事务写转换审计 → 置状态 → 幂等重放」。禁在服务里复制 #72/#71/#74 的判定逻辑；只调用并映射结果。

### D 断言前缀与白名单

断言前缀：`ST-`（状态机纯函数）、`EN-`（启用）、`HL-`（停用/急停/停机评估/恢复）、`AU-`（审计与边界）。与 #74 的 `MH-` 不冲突。白名单见 §9；十三门禁不新增、不放宽。

### E 与 #76 边界

重启、升级、跨进程状态的可观察验收归 #76；本票只交付五态、转换与「重启默认 `disabled`」这一事实，不实现持久化、不在启动时自动启用/恢复。

---

## §5 状态机（唯一真值 = 本模块转换表）

五态（顺序固定）：`disabled`（未启用）、`enabled`（已启用）、`stopped`（已停机）、`estop`（急停中）、`pending_recovery`（待恢复）。任一时刻恰一值。

| 当前 | 事件 | 目标 | 说明 |
| :--- | :--- | :--- | :--- |
| `disabled` | `enable` | `enabled` | 四项前置通过并消费确认 |
| `enabled` | `disable` | `stopped` | #74 `manual_estop` 口径；不自动恢复 |
| `enabled` | `estop` | `estop` | 同上，意图为人工急停 |
| `enabled` | `halt_stop` | `stopped` | #74 `assess` 判定 `stop`（含日/周/回撤停机） |
| `enabled` | `halt_unknown` | `pending_recovery` | #74 判定 `unknown`（证据不可用，fail-closed） |
| `enabled` | `halt_none` | `enabled` | 无停机；状态不变、零本服务写 |
| `stopped` / `estop` / `pending_recovery` | `resume_settled` | `disabled` | #74 `resume` 成功；**不回 `enabled`**（恢复 ≠ 重新启用） |
| 其余组合 | — | 拒绝 | 返回 `managed_hosting_state_conflict`；状态不变、零写、不调 #74 |

规则：
1. 每次读状态都必须仍是上表允许的组合；非法转换先拒绝、后动作，拒绝路径对业务表与审计行**零写**。
2. `enable` 只允许从 `disabled` 出发；`stopped/estop/pending_recovery` 需先 `resume` 成功回到 `disabled`，再 `enable`（强制新的二次确认；不沿用旧确认）。
3. `stopped` 与 `pending_recovery` 的区别：前者是**已知**停机结论（`reason_code` 有值）；后者是**未判定**（证据不可用，`reason_code='unknown_state_reconcile_required'`），必须对账后才能 `resume`。
4. 无定时器、无自动转换：对账成功、健康恢复本身**不改变**状态；只有显式入口改变状态（验收 4）。

纯模块导出（形状固定，命名可微调但语义不得变）：

```ts
export const MANAGED_HOSTING_STATES = ['disabled','enabled','stopped','estop','pending_recovery'] as const;
export type ManagedHostingState = (typeof MANAGED_HOSTING_STATES)[number];
export type ManagedHostingEvent =
  | 'enable' | 'disable' | 'estop' | 'halt_stop' | 'halt_unknown' | 'halt_none' | 'resume_settled';

export function nextManagedHostingState(
  state: ManagedHostingState,
  event: ManagedHostingEvent,
): { readonly ok: true; readonly state: ManagedHostingState }
 | { readonly ok: false; readonly reason: 'managed_hosting_state_conflict' };
```

---

## §6 服务接口与错误语义

```ts
export class ManagedHostingService {
  get state(): ManagedHostingState;
  enable(ctx: ManagedHostingContext): ManagedHostingEnableOutcome;            // 同步：consume 同步
  disable(ctx: ManagedHostingContext): Promise<ManagedHostingTransitionOutcome>;
  estop(ctx: ManagedHostingContext): Promise<ManagedHostingTransitionOutcome>;
  halt(ctx: ManagedHaltContext): Promise<ManagedHostingTransitionOutcome>;     // 透传 #74 assess
  resume(input: ManagedResumeContext): ManagedHostingTransitionOutcome;       // 透传 #74 resume
}
```

- `ManagedHostingContext` = `{actor, request_id, occurred_at}`，形态校验同 #72/#74（`^[A-Za-z0-9_.:@-]{1,128}$`；时刻可解析）；非法 → 抛 `trade_invalid_argument`（零写）。
- 领域拒绝**不抛**，返回 `ok:false` + 本地 `reason` + 当前 `state`（不落 `reason_code`）。
- **启用校验顺序固定（v1.1）**：①配置完整性 → ②二次确认（`consumed` → `managed_confirmation_unavailable`；`missing/expired/digest_mismatch/revoked` → `managed_confirmation_invalid`）→ ③所有者 → ④状态（非 `disabled` → `managed_hosting_state_conflict`）。先命中者为准；同一失败条件在任何状态下给同一原因。
- 本服务只按自己的锚点判重放（`managed_hosting` 科目）：同 `request_id` 命中但 `payload.kind` 与本次意图不符 → 抛 `trade_duplicate_id`（不做跨类冒充，沿用 #74 R-74-1 纪律）。`disable/estop/halt` 与 #74 链路共用同一 `request_id` 是设计内（#74 自写 `trading_arm_gate` 行），**不**因该科目已存在而拒绝。
- 审计写失败 → 异常上抛；**状态不变**（不得半条记录半次切换）。已发生时序例外见 §7.3。
- `enable` 成功形状：`{ok:true, state:'enabled', audit_event_id, confirmation_audit_event_id, duplicate}`；`duplicate=true` 表示同 `request_id` 重放，未产生新行。
- 转换形状：`{ok:true, state, changed, audit_event_id, halt: {status, reason_code, cancelled_count, kept_count, pending_count, protection_orders, duplicate}}`；`halt_none` 时 `changed=false`、`audit_event_id=''`。
- `resume` 拒绝不置状态、零本服务审计（#74 拒绝路径本就零审计）；成功写一条 `managed_hosting_settled` 行并置 `disabled`。

---

## §7 审计（只复用既有 action，不新增 action / 表）

### 7.1 转换行科目（本服务自写）

| 转换 | action | entity_type | payload.kind | before_state | after_state |
| :--- | :--- | :--- | :--- | :--- | :--- |
| disabled→enabled | `host.toggle` | `managed_hosting` | `managed_hosting_enable` | `{state:'disabled'}` | `{state:'enabled'}` |
| enabled→stopped（disable） | `host.toggle` | `managed_hosting` | `managed_hosting_disable` | `{state:'enabled'}` | `{state:'stopped'}` |
| enabled→estop | `host.toggle` | `managed_hosting` | `managed_hosting_estop` | `{state:'enabled'}` | `{state:'estop'}` |
| enabled→stopped/pending（assess） | `host.toggle` | `managed_hosting` | `managed_hosting_halt` | `{state:'enabled'}` | `{state:'stopped'\|'pending_recovery', halt_status, reason_code}` |
| stopped/estop/pending→disabled | `host.toggle` | `managed_hosting` | `managed_hosting_settled` | 原状态 | `{state:'disabled', watermark}` |

- `entity_id = <mode>:<maskLiveAccountId(account)>`；before/after/payload 不得出现 `account_id` 明文、凭证键名、绝对路径；payload 只放状态、计数、`reason_code`。
- 消费行（`config.change` / `managed_config_confirmation` / `managed_confirmation_consume`）由 #72 `consume` 写，本服务不重复写。
- 停机行（`host.toggle` / `trading_arm_gate` / `kind='managed_halt'` + 撤单行、`risk.reject` / `managed_halt` / `managed_halt_unknown`）由 #74 写，本服务不重复写。

### 7.2 幂等锚点

本服务以 `(request_id, 'host.toggle', 'managed_hosting')` 查重（`TradeRepository.findAuditEventByRequest`）。命中且 `payload.kind` 与本次意图一致 → 重放首次结论（`duplicate=true`，不置状态、不调下游）；不符 → `trade_duplicate_id`。

### 7.3 已知时序例外（记录）

`disable/estop/halt` 先调 #74（其内部事务自洽，失败即回滚并抛出）；随后写本服务转换行。若 #74 成功而本服务转换行审计失败：抛错、**状态保持原值**，但闸门已按 #74 关闭（安全方向；live 无入场装配）。同 `request_id` 重试：本服务锚点缺失 → 再调 #74 得重放结论 → 补写转换行成功，即收敛。此为「跨服务两事务不可原子」的固有缺口，由重试收敛兜底，记录为已知限制（#210 补字段时不改口径）。

---

## §8 验收断言（逐条自动化，计数固定）

### ST（纯模块）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| ST-01 | 五态常量顺序与取值固定，非法输入值拒绝（不给第五态外的值） | 返回值 |
| ST-02 | 上表 9 个允许组合逐一返回目标态 | 表驱动 |
| ST-03 | 其余 26 个组合（5 态×7 事件减 9 个允许）全部 `managed_hosting_state_conflict` | 表驱动 |
| ST-04 | `halt_none` 仅 `enabled` 允许且状态不变；其余拒绝 | 表驱动 |
| ST-05 | 纯函数零 IO：模块不 import 存储/主进程/时钟（静态扫描 + 源码断言） | 静态 |
| ST-06 | 状态只以常量集合取值（无自造字符串） | 静态 |

### EN（启用）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| EN-01 | 配置缺 strategy/whitelist/budget/leverage/on_disconnect 任一 → `managed_config_incomplete`，`missing` 只含字段名；零写 | 结果 + 行数 |
| EN-02 | 确认缺失 / 过期 / digest 不一致 / 已撤销 → `managed_confirmation_invalid`；**已消费** → `managed_confirmation_unavailable`（与 #72 `consume` 同因，任何状态一致）；零写 | 结果 + 行数 |
| EN-03 | `resolve()='none'` 或与配置 `strategy` 不一致 → `managed_owner_conflict`；零写 | 结果 |
| EN-04 | 状态非 `disabled`（四种）且确认有效 → `managed_hosting_state_conflict`；不调用 `consume`；零写 | 结果 + 调用计数 |
| EN-05 | 成功：`consume` 先于转换行；恰 2 行（consume 1 + 转换 1）；状态 `enabled`；闸门仍 `armed=false`；返回两 event_id | 审计行 + gate |
| EN-06 | 同 `request_id` 重放 → `duplicate=true`、零新增行、状态不变；不同意图（kind 不符）→ `trade_duplicate_id` | 行数 |
| EN-07 | 确认已消费（任意状态、任意 `request_id`）→ `managed_confirmation_unavailable`；成功启用后（`enabled`）再启用且确认**有效** → `managed_hosting_state_conflict`（EN-04 同因）；零写 | 结果 |
| EN-08 | 注入 consume 审计失败 → 事务回滚、异常抛出、状态 `disabled`、0 行；同 `request_id` 重试成功（回滚已清除） | 注入 |
| EN-09 | 注入转换行审计失败（consume 已成功）→ 异常、状态 `disabled`；同 `request_id` 再调得 `managed_confirmation_unavailable`（记录恢复路径：新确认 + 新 request_id） | 注入 |
| EN-10 | 所有拒绝路径业务表与审计行数前后不变（快照对比，含 WHITELIST/确认行） | 行数 |

### HL（停用 / 急停 / 停机评估 / 恢复）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| HL-01 | `disable`：调用 #74 `manual_estop`；闸门 armed 时其至少写 1 条 `managed_halt` 行（有撤单目标时另有 `managed_halt_cancel` 行）且撤入场单；armed=false 时其零行；两种都写本服务 1 条 `managed_hosting_disable`；状态 `stopped` | 行数 + 状态 |
| HL-02 | `estop`：同上路径，状态 `estop`，本服务行 kind `managed_hosting_estop` | 行数 |
| HL-03 | `halt`(assess)：`stop`→`stopped`（一条 `managed_hosting_halt`，含 `reason_code`）；`unknown`→`pending_recovery`（含 `unknown_state_reconcile_required`）；`none`→状态不变、零本服务行 | 三种结论 |
| HL-04 | 不自动恢复：停机/急停后健康与对账成功不改变状态（无定时器、无订阅）；重复读状态恒定 | 状态 |
| HL-05 | `resume` 成功 → 状态 `disabled`（不回 `enabled`）；一条 `managed_hosting_settled`；#74 写 `manual_resume`；闸门 armed 由 #74 负责 | 状态 + 行 |
| HL-06 | `resume` 被拒（health unknown / protection unconfirmed / flags≠none）→ 状态不变、零本服务行、#74 拒绝零审计 | 行数 |
| HL-07 | 五个写入入口（enable/disable/estop/halt/resume）同 `request_id` 重放 → `duplicate=true`、零新增行、状态为首次结论 | 行数 |
| HL-08 | 非法入口（`disabled` 下 disable/estop/halt；`stopped` 下 enable）→ `managed_hosting_state_conflict`、零写、不调 #74 | 调用计数 |
| HL-09 | #74 注入异常 → 状态不变、异常抛出、本服务 0 行；同 `request_id` 重试收敛（见 §7.3） | 注入 |

### AU（审计与边界）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| AU-01 | 本票新写入只用 `host.toggle`；`entity_type` 只新增值 `managed_hosting`；`payload.kind` ∈ 5 个 `managed_hosting_*`；无新 action、无新表、`LATEST_SCHEMA_VERSION` 不变 | 静态 + 行 |
| AU-02 | `entity_id` 脱敏、before/after/payload 无 `account_id` 明文/凭证键名/绝对路径（复用 #74 MH-07 扫描口径） | 行内容 |
| AU-03 | IPC 仍 13 通道且无托管通道；`src/renderer`/`src/preload` 对 `managed_hosting` 0 命中且两目录 0 diff；`src/main/**` 对 `.arm()` 调用 = 0；live 视图 `new_risk_allowed:false` 既有断言不回归 | 静态 + 既有测试 |
| AU-04 | 边界 diff 按 #74 契约 v1.3 §5 合入后判据：`M = git merge-base origin/main HEAD`，`git diff M..HEAD -- <§9 禁止路径>` 为空，并断言 `<BASE>` 为 `M` 祖先（`git merge-base --is-ancestor <BASE> M` 退出码 0） | 静态 |
| AU-05 | `output/issue-224/audit-hooks.md` 的转换表与代码常量一一对应（行数一致、kind 集合相等） | 文档 + 代码 |

**负向用例清单（必含）**：EN-01/02/03/04/07/09、HL-06/08、ST-03/04、AU-03（渲染/预加载 0 命中）、EN-10（零写）。

---

## §9 白名单与禁止路径

允许写入（**仅**这些）：
- `apps/desktop/src/trade/managed-hosting.ts`（新）
- `apps/desktop/src/main/managed-hosting-service.ts`（新）
- `apps/desktop/src/trade/index.ts`（**仅追加导出**，不改既有行）
- `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`（新）
- `output/issue-224/**`（新：README、assertion-matrix、audit-hooks、logs、已知限制）

禁止路径（`git diff M..HEAD -- <以下>` 必须为空；`M` 按 §8 AU-04 口径）：
`apps/desktop/src/storage`、`apps/desktop/src/renderer`、`apps/desktop/src/preload`、`apps/desktop/scripts`、`apps/desktop/package.json`、`docs/**`、`contracts/**`、`apps/desktop/src/main/ipc-manifest.ts`、`apps/desktop/src/main/host-ipc.ts`、`apps/desktop/src/main/managed-config-service.ts`、`apps/desktop/src/main/live-managed-halt-service.ts`、`apps/desktop/src/main/live-safety-service.ts`、`apps/desktop/src/trade/recovery.ts`、`apps/desktop/src/trade/live-safety.ts`、`apps/desktop/src/trade/auto-open-owner.ts`、`apps/desktop/src/trade/account-risk*.ts`、`apps/desktop/src/trade/managed-halt.ts`、`apps/desktop/src/trade/managed-config*.ts`。

为什么禁止改既有服务：本票只调用它们；任何判定/口径修正必须回各自的票与契约版本，不得在 #224 内顺手改（避免跨票口径漂移与白名单膨胀）。

---

## §10 分流、顺序、回交

- **单切片 → BackendBot**（非界面）。分支从**切片基线** `<BASE>`（= 本契约入档后的 `origin/main`）起，命名 `zengyufei/trade-keel-224-managed-hosting`。
- 若期间 main 前进：用 merge commit 并入（禁 rebase/amend/squash），并入后边界判据按 §8 AU-04 的 merge-base 口径。
- 流程：实现 + 自跑十三门禁 → 回交 head/tree/父链/提交数/门禁读数 → **ArchBot 复核冻结** → **ReviewBot 独立复核**（ST/EN/HL/AU 全量，含注入与零写）→ **PMBot 推送/PR/全量复跑/请 owner 授权** → merge commit 合入 → 删远端分支。
- 若断言要求真实交易所写、新迁移、新 IPC 或改既有服务：**停并回报**（§2），不自行扩范围；我出新版本或另开票。

---

## §11 证据包（REQ-G-06）

`output/issue-224/`：
1. `README.md`：范围、白名单、门禁读数、已知限制、本版不做。
2. `assertion-matrix.md`：ST-01…AU-05 共 **30** 条的编号、断言、证据（行数/状态/静态）。
3. `audit-hooks.md`：转换 × `{action, entity_type, payload.kind, before/after, actor, request_id 来源, #210 建议补字段}`；**本票不新增 action、不写新表**的声明；`resume` / `halt` 的 #74 行另列。
4. `logs/`：十三门禁日志（`npm test` 含 build + 全量 + 三扫描；`typecheck`、`scan:*`、`drill:*`、`evidence:marker`、`build`）。
5. 测试摘要（`tests N / pass N / fail 0 / skipped 0`）与已知问题。

证据零真实凭证、零真实账户明文、零绝对路径；测试用合成 `acct_drill_*` scope。

---

## §12 与相邻票的边界

| 票 | 本票消费 | 本票不实现 |
| :--- | :--- | :--- |
| #71 | `AutoOpenOwnerStore.resolve()` 只读 | 所有者切换、占用统计 |
| #72 | `validateEnablement` / `consume` | 配置写入、确认创建/撤销、digest 口径 |
| #74 | `applyHalt(assess/manual_estop)`、`resume`、撤单与 `managed_halt` 审计 | 停机判定阈值、撤单计划、对账 |
| #76 | 状态机五态与「重启默认未启用」 | 重启/升级验收、持久化、自动启用 |
| #77 | `disable/estop` 复用 #74 停机的撤单与保护保留 | 显式退出、未知撤单语义 |
| #210 | 审计挂点清单（`output/issue-224/audit-hooks.md`） | 审计字段落库口径、补 `host` 类要素 |
| #233 | 无 | 唤醒事件看门狗、断线即停机 |

---

## §13 待决与记录（Q-224）

- **Q-224-1（记录，不阻塞）**：`disable` 与 `estop` 共用 #74 `manual_estop`，两者在 #74 侧审计形状相同，仅本服务转换行可区分。若 #210 需要独立「停用 vs 急停」的 `reason`，须 #74 后续版本扩展 trigger；本票不改 #74。
- **Q-224-2（已决，A2）**：启用不 arm。决定人：ArchBot；依据 owner 边界 3 + #68 A-04 + #71 live 无入场装配；适用范围：本票全部启用/停用路径；若 owner 反悔须新版本并补恢复前置。替代旧结论：无（本票首次裁定）。
- **Q-224-3（已决）**：`resume` 成功 → `disabled`（不自动回 `enabled`）。依据 PMBot 准入验收 4 与 #74 口径；`stopped` 下欲再启用必须「resume 成功 → enable（新确认）」两步。
- **Q-224-4（风险，报备）**：`enable` 四项前置不含对账/保护证据（A2 下不 arm，故不构成风险）；若将来启用即 arm，须先补前置，否则绕过 #68 闭环。
- **Q-224-5（已决，v1.1）**：v1 的 EN-02（consumed→invalid）与 EN-07（consumed→unavailable）对同一可观察给出两种原因，属契约缺陷；v1.1 写死「consumed → `managed_confirmation_unavailable`，任何状态一致」，并固定校验顺序。决定人：ArchBot；依据 #72 既有原因：`ManagedConsumeUnavailableReason='managed_confirmation_unavailable'`（`src/main/managed-config-service.ts:55`）与 `consume` 的「原子消费（供 #224 启用）」注释（同文件 `:433`）。替代旧结论：EN-02 的「已消费→invalid」、v1 未固定顺序的口径。

---

## §14 版本与冻结

- 本文件为 **v1.1** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算；公布后不再编辑，修订出新版本号）。
- 版本历史：v1（五态状态机 + 五入口服务 + 审计挂点 + 30 条断言；裁定 A1 不落库 / A2 启用不 arm / A3 共用 #74 停机口径 / A4 四项前置与所有者冲突判据；白名单与 #76/#210 边界）→ v1.1（本版：A4 的 strategy 改读 `ManagedConfigStore.read()`；DI 增加 `db`、`owner` 改结构端口 `ManagedOwnerResolver`；固定启用校验顺序并写死 consumed 原因 `managed_confirmation_unavailable`；EN-02/04/07 措辞修正；其余不变）。
- 版本号规则：v1.2、v1.3… 每次口径变化出一版；实现者遇未覆盖冲突必须**停并回报**，不得自行解释。
