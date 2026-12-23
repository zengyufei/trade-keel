# 实现契约 v1 — 策略 B 信号证据与拒绝原因展示（REQ-T4-03）

| 项 | 值 |
|---|---|
| 契约版本 | v1.1（v1 勘误：固定样本数 12→11，见 §13） |
| 日期 | 2026-12-23 |
| 原事项 | zengyufei/trade-keel #57（REQ-T4-03），PMBot 派单 |
| 设计输入 | `~/.orca/bots/designbot/deliveries/trade-keel-57/02_spec/display-spec.md` v1.0（PMBot 已归档 issue #57 comment 7980156282）、`design-brief.md`、`OPEN_QUESTIONS.md`、`01_evidence/research-facts.md` |
| 基线 | `origin/main = b8fd3a902dcbc67b6764ba64c4222528f94be358`（#56 合并后） |
| 前置 | #55（PR #203, merge 21162e90）、#56（PR #204, merge b8fd3a90）均 CLOSED；参数快照 `B-v0.1-research-2040ff951dbca4d8`、规则 `B-v0.1`、OWNER-DECISION `owner_confirmed` 已落在 `output/issue-55/`、`output/issue-56/` |
| 本契约落位 | 实现阶段逐字落 `output/issue-57/CONTRACT-v1.md`（BackendBot 写入） |
| 分流 | BackendBot（数据/通道/样本）→ FrontendBot（派生/面板）→ ReviewBot 独立复核 → PMBot 建 PR 与合并 |
| 状态 | 待派工 |

标注：`[契约]` 本契约定死、实现不得改；`[设计]` 引自 display-spec.md 的条款号；`[观察]` 基线仓库事实。

---

## 1. 范围与不做

**做**：在桌面端现有单页新增一个**只读** panel「策略 B 信号证据」，渲染一条 `SignalEvidenceRecord`：身份行、冻结横幅、结论带、触发与时效、证据 D1–D5、原因 R1–R6、版本条；数据经**一个新增只读 IPC 通道**读取；固定样本可切换（受控环境变量）；A1–A10 可观察验收有自动化断言。

**不做**（硬边界，出现即缺陷）：

1. 不新增/修改任何领域码、参数、指标判定、回放逻辑；**不得修改** `apps/desktop/src/trade/strategy-b-v01.ts`、`strategy-b-params.ts` 的任何行为或类型字段。
2. 不新增路由、窗口、信号列表页、图表库、第三方依赖；不改 `package.json` 依赖。
3. 不提供任何交易动作或入口（下单、撤单、平仓、确认入场、arm/disarm）；不因界面展示改变准入或冻结门（AC4、Q3）。
4. 不发起网络请求：渲染进程受现有 CSP（`default-src 'none'`）约束；#57 **不连** K 线服务、不连交易所、无 `fetch`/`WebSocket`/`XMLHttpRequest`；`src/trade/**` 静态扫描继续禁止外部 URL 与 `fetch(`。[契约]
5. 不读 `OWNER-DECISION.json`，不在界面或前端派生 `owner_confirmed`；唯一权威是本次输出的 `parameter_status`。[设计 §6.2][契约]
6. 不前端重算价格极值、背离、阈值、距离、根数；不解析 `rule_trace` 拼装指标；null 不显示为 `0`/`—`/空串。[设计 §3、§5.2]
7. 不展示胜率/收益/概率/期望/置信度/评分/AI 解释/买卖建议/「已验证最优」「已批准默认」「推荐参数」。不新增「信号等级=强弱」语义。[设计 §11]
8. 与 #58（A/B 账本）零交叉：不改交易会话、存储表、持仓/委托视图；不引用账本字段。[契约]

---

## 2. 数据契约

新增文件 `apps/desktop/src/trade/signal-evidence-contract.ts`，**只放类型，不放运行时值**（preload 打包会内联其 import，任何运行时依赖都会污染 IPC 清单模块）。以下为该文件全文要求：

```ts
import type {
  BExtremeEvidence,
  BInvalidation,
  BMacdDivergenceEvidence,
  BRsiDivergenceEvidence,
  BSignal,
  BVolumeWeaknessEvidence,
  BZoneEvidence,
  StrategyBReplayOutput,
} from './strategy-b-v01';
import type { StrategyBParameterStatus } from './strategy-b-params';

/** 读记录里的回放输出：与 StrategyBReplayOutput 逐字段相同，仅允许 parameter_status 缺失。 */
export type SignalEvidenceOutput = Omit<StrategyBReplayOutput, 'parameter_status'> & {
  readonly parameter_status: StrategyBParameterStatus | null;
};

/** 等待态观测视图（G-01）。仅等待态允许非 null；每个字段都可以为 null → 缺项。 */
export interface SignalObservationView {
  readonly setup_confirm_time: string | null;
  readonly direction: 'long' | 'short' | null;
  readonly zone: BZoneEvidence | null;
  readonly previous_extreme: BExtremeEvidence | null;
  readonly new_extreme: BExtremeEvidence | null;
  readonly macd_divergence: BMacdDivergenceEvidence | null;
  readonly rsi_divergence: BRsiDivergenceEvidence | null;
  readonly volume_weakening: BVolumeWeaknessEvidence | null;
  readonly fib_anchor_a: string | null;
  readonly fib_anchor_b: string | null;
  readonly fib_range: string | null;
  readonly trigger_threshold: string | null;
  readonly current_bar_open_time: string | null;
  readonly current_close: string | null;
  readonly distance_to_trigger: string | null;
  readonly distance_ratio: string | null;
  readonly wait_bar_index: number | null;
  readonly wait_max_5m_bars: number | null;
  readonly remaining_bars: number | null;
  readonly expires_at: string | null;
}

/** 宿主上下文（G-02）：标的/周期由宿主注入，不从输出字段猜。 */
export interface SignalEvidenceContext {
  readonly instId: string | null;
  readonly bar: string | null;
  readonly instrument_provenance: 'synthetic_fixture' | 'market_data';
  readonly kline_jump: 'preview_only' | 'disabled';
}

/** IPC 返回的唯一载荷。output 原样透传，不裁剪、不聚合、不改写。 */
export interface SignalEvidenceRecord {
  /** 固定样本档案标识，如 'S57-S16'；用于区分 sample_id 相同的样本。 */
  readonly record_id: string;
  readonly output: SignalEvidenceOutput;
  readonly observation: SignalObservationView | null;
  readonly context: SignalEvidenceContext;
}
```

口径（全部 `[契约]`）：

1. **output 是唯一领域事实**：价格、阈值、时点、布尔一律取自 `output`；面板只排版，不换算、不四舍五入（小数原串照显；DIF/RSI 4 位小数且 `title` 留原值）。
2. **observation 语义**（G-01 定名，字段名即上表，不得另起别名）：
   - 仅当 `output.signal === null && output.state === 'waiting_trigger'` 时允许非 null；其他 state 必须 `null`。
   - `distance_to_trigger`：方向感知，**正值=尚未到达（还差这么多），0 或负值=已穿越**；十进制字符串，后端计算。
   - `distance_ratio`：`|distance_to_trigger| / trigger_threshold × 100` 的十进制字符串，4 位小数，**数值本身即百分比**（例 `"0.3999"` 展示为 0.3999%）；后端计算，前端不重算。
   - `wait_bar_index`：已等待根数 1..12；`wait_max_5m_bars`：固定 12；`remaining_bars = wait_max_5m_bars - wait_bar_index`。
   - `expires_at`：**第 12 根（最后可触发根）的 open_time**（UTC RFC3339）。
   - `current_bar_open_time` / `current_close`：观测根的开盘时点与收盘价原串。
   - 各证据字段为 `null` 时按「缺项」显示，不得由相邻字段推断。
3. **context**：`instId`/`bar` 由宿主注入；`instrument_provenance` 标明样本是合成夹具还是行情；`kline_jump` 标明宿主能力（v1 恒为 `'preview_only'`，无宿主能力时 `'disabled'`）。无 `instId`/`bar` 时回查入口禁用并写原因，界面不显示假标的。
4. **record_id** 是固定样本档案标识（`S57-S16` 等），不是领域码；显示于面板标题副行与版本条，`sample_id` 照旧原样显示。若两者不同，界面同时展示，不合并、不改写。

---

## 3. G-01…G-07 定死结论

| ID | 结论（定死） | 落位 / 字段 | 验收 |
|---|---|---|---|
| G-01 | 新增只读**观测视图** `observation`（不塞进 `StrategyBReplayOutput`，避免改冻结输出类型）。字段名见 §2，语义见 §2.2。后端未给 observation（等待态）时界面显示固定缺项文案「不可计算（后端尚未提供）」，禁止用其他价自算。 | `signal-evidence-contract.ts`；样本 `S57-OBS` 提供示意值 | T-OBS |
| G-02 | `{instId, bar}` 由**宿主上下文**注入 `context`；回查 = **面板内只读预览**（显示标的、周期、open_time、查询参数），#57 不发起 K 线 HTTP、不新增路由/图表。缺 `instId`/`bar` 或 `kline_jump='disabled'` → 按钮禁用 +「不可回查：缺少标的或周期」。K 线服务实际取数与视图承载另立后续票（PMBot 决定是否开票）。 | `SignalEvidenceContext`；`KlineJumpLink` | T-KLINE-PREVIEW / T-KLINE-DISABLED |
| G-03 | **不新增** `missing_reason`/`insufficient_data` 字段。缺项判定在展示层：`null`/`undefined`/空串/非有限数 → 缺项，固定文案「缺项 · 不可计算」+「数据不足或不可计算」。后端未来补显式原因码须另立契约。 | `signal-presentation.ts` 的 `isMissing()` | T-MISSING |
| G-04 | 接受展示层派生状态标识 `research_baseline_not_frozen`（`data-state`），**不是**领域码；`parameter_status` 为唯一权威；缺失/矛盾 fail closed 到「按未冻结」。派生函数 `deriveFreezeState()` 单点实现，横幅与版本条同源。 | `signal-presentation.ts` | T-FREEZE-PENDING / T-FREEZE-OWNER / T-FREEZE-UNKNOWN |
| G-05 | 拒单码→中文表做成**单一词典** `REJECTION_LABELS`（29 码、4 组、`docQuote` 布尔照录设计附录 A）；中文状态 = 设计拟译 v1；界面**始终显示码原文**，中文为辅。权威释义发布前不修改词典语义，只走后续票。未收录码显示「未知领域码 `{code}`（未收录 · 仍为拒单）」，不隐藏、不臆造。 | `signal-presentation.ts` | T-LABELS |
| G-06 | 新增**只读 IPC 通道** `signal:evidence`（invoke，无参数），返回 `SignalEvidenceRecord`；不复用 `trade:*`、无写通道、无推送订阅。通道名唯一事实源为 `ipc-manifest.ts`，同步改契约文档 §3/§5/§10 并加测试。 | manifest / host-ipc / preload / docs | T-IPC |
| G-07 | 产品默认态 = 产品回放 `pending_owner_decision`（研究快照），主视觉为未冻结横幅；`owner_confirmed` 仅存在于**验收证据包样本**（`S57-FROZEN-OWNER`）与真实输出落盘时，界面原样显示。运行时不读 owner 文件、不提供冻结态开关。固定样本入口 = 环境变量 `TRADEKEEL_SIGNAL_SAMPLE`（见 §6），仅选择样本，不改变样本内 `parameter_status`。 | 环境变量 + 样本目录 | T-FREEZE-* / T-SAMPLE-ENV |

---

## 4. IPC 契约（G-06）

| 项 | 值 |
|---|---|
| 通道名 | `signal:evidence`（`IPC_CHANNELS.signalEvidence`） |
| 方向 / 形态 | renderer → main，`invoke`，args `none` |
| 返回 | `SignalEvidenceRecord`（§2） |
| preload 方法 | `getSignalEvidence(): Promise<SignalEvidenceRecord>` |
| 清单条目 | `{ channel:'signal:evidence', direction:'renderer-to-main', transport:'invoke', args:'none', returns:'SignalEvidenceRecord', preloadMethod:'getSignalEvidence' }` |
| 参数校验 | 不接受任何参数；带参 → `ipc_bad_args` |
| 会话未就绪 | 回 `ipc_internal`（与 `tradeSession?` 同口径），不泄露细节 |
| 错误 | 只走既有 `ipc_forbidden`/`ipc_bad_args`/`ipc_internal`；不经此通道回传任何领域码 |
| 文档 | 改 `docs/architecture/desktop-ipc-contract.md`：§3 表新增一行、§5 新增参数规则、新增 §10.5「`signal:evidence` 返回字段白名单」（逐字段列 §2 的 record/output/observation/context）；ArchBot 复审后才可定稿 |

实现要点 `[契约]`：

- `apps/desktop/src/main/signal-evidence-session.ts`：`class SignalEvidenceSession { constructor({sampleId}: {sampleId?: string}); evidence(): SignalEvidenceRecord }`，只做样本查找与返回，**无副作用**；另导出 `resolveSignalEvidenceSampleId(env): string`（读 `TRADEKEEL_SIGNAL_SAMPLE`，未知值回落默认样本并返回默认 id，不抛错）。
- `apps/desktop/src/main/index.ts` 构造一次 session，传入 `registerHostIpc({ ..., signalEvidenceSession })`；`registerHostIpc` 增加可选注入口，未注入口时 handler 回 `ipc_internal`。渲染进程不读环境变量、不持有路径。
- `apps/desktop/src/preload/host-api.ts` 增加 `getSignalEvidence`；`preload.ts` 无需改（bridge 由 `createHostApi` 组装，若实际实现需要改则允许改 `preload.ts` 但写入范围仍限清单内）。
- 更新冻结断言：`test/ipc-manifest.test.mjs`（通道列表 10→11、`RENDERER_CALLABLE_CHANNELS` 9→10、`ALL_PRELOAD_METHODS` 列表与顺序）、`test/host-ipc.test.mjs`（注册集合自动对比、加本通道三例）、`test/preload-contract.test.mjs`（本方法调用路由一例）。**不得**删除既有断言，只能按新契约扩列。

---

## 5. 固定样本目录（数据事实）

新增 `apps/desktop/src/trade/signal-evidence-catalog.ts`，导出 `SIGNAL_EVIDENCE_SAMPLES: readonly SignalEvidenceRecord[]` 与 `DEFAULT_SIGNAL_SAMPLE_ID = 'S57-S16'`、`findSignalEvidenceSample(id?)`。**catalog 是运行时唯一数据源**；`output/issue-57/samples/*.json` 由 `generate-samples.mjs` 从 `dist/trade/signal-evidence-catalog.js` 生成（#55 同款做法），测试断言 catalog 与 JSON 深相等，杜绝漂移。

11 条样本（`record_id` = 环境变量取值；§5 表为准）：

| record_id | 来源 | 期望 verdict | 冻结变体 | 用途 / 关键断言 |
|---|---|---|---|---|
| `S57-S16`（默认） | issue-55 `sample-S16-fib-wait12-trigger.json` 的 `output` 原样 | `established` | pending | A1：zone 来源/周期/3 时点/中心价/ATR/区间、前/新极值价格与 DIF、MACD 两条件与 `satisfied=true`、RSI、量 `median_20 1000`/`threshold 900`、阈值 `94.57820000`、`close 94.6000`、触发根 `01:45Z`/`01:50Z`、`wait_bar_index 12`、无拒单无失效 |
| `S57-S11` | issue-55 `sample-S11-no-macd-rsi-volume-satisfied.json` 的 `output` 原样 | `waiting` | pending | A4：`signal=null`、`decision_reasons=['no_macd_divergence']`；主句含「无 MACD 背离（硬条件未满足）→ 不可入场」；无「已触发/满足入场条件」正向元素；观察位显示「不可计算（后端尚未提供）」 |
| `S57-S17` | issue-55 `sample-S17-invalidation-wait-timeout-13.json` 的 `output` 原样 | `invalidated` | pending | A6：R2「失效原因（过程原因 · 非拒单）」+「等待超时（12 根 5m 内未触发）」+ `2026-01-02 01:50 UTC` + bar `01:45Z` + 根序号 309 + 回查；无 R1 |
| `S57-S21` | issue-55 `sample-S21-entry-risk-stop-too-wide.json` 的 `output` 原样 | `rejected` | pending | A7：R1 码 `risk_stop_too_wide`、分组「风险」、中文「止损距离过宽」；`fill_time=null` →「未成交（无成交时点）」；R3 与 R1 分区 |
| `S57-S20` | issue-55 `sample-S20-invalidation-rescan-second-setup.json` 的 `output` 原样 | `established` | pending | 派生优先级：`signal != null` 压过历史 `invalidation`；副行追加「回放未运行：<not_run_reasons 原文>」；失效卡标注「历史失效（属于更早的 setup）」 |
| `S57-OBS` | S16 的 5m 证据 + 构造 observation（示意）；output 覆盖为 `state:'waiting_trigger'`、`signal:null`、`decision_reasons:['waiting_trigger']`（**不得含 `no_macd_divergence`**，否则 4a 主句优先） | `waiting`（观察 ✔ 齐备） | pending | A3：`setup_confirm_time 2026-01-02T00:50:00Z`、`current_bar_open_time 2026-01-02T01:20:00Z`、`current_close "94.20"`、`trigger_threshold "94.57820000"`、`distance_to_trigger "0.3782"`、`distance_ratio "0.3999"`、`wait_bar_index 6`、`wait_max_5m_bars 12`、`remaining_bars 6`、`expires_at 2026-01-02T01:45:00Z` |
| `S57-NOT-RUN` | S11 的 output + `conclusion:'NOT RUN'`、`state:'ended'`、`not_run_reasons:['缺少入场可成交方向报价(ask):2026-01-02T00:55:01Z']` | `not_run` | pending | A2 禁用样本：`context={instId:null,bar:null,instrument_provenance:'synthetic_fixture',kline_jump:'disabled'}`；识别行「回放：未运行（NOT RUN）」+原因原文 |
| `S57-MISSING` | S16 的 output，`signal.macd_divergence.dif/new_dif` 置 null、`volume_weakening.median_20` 置 null（`satisfied` 仍 true） | `established` | pending | A5：≥2 个「缺项 · 不可计算」；不出现 `0`/`—`/空串占位；结论不因展示字段缺失改变 |
| `S57-CONFLICT` | S16 的 output，`signal.macd_divergence.satisfied=false`（防御） | `unknown` | pending | 顶部「数据不一致：信号记录与硬条件结论冲突，按未成立展示」；不出现「满足入场条件」 |
| `S57-FROZEN-OWNER` | S16 + `parameter_status={state:'owner_confirmed',frozen:true,owner_decision_ref:'zengyufei/trade-keel#55#issuecomment-7976687311'}` | `established` | 已冻结 | A8：徽章「owner 已确认 · 已冻结」；ref 为非 http(s) → 纯文本（不得拼假 URL；`src/trade` 禁外部 URL）；横幅/页脚一致 |
| `S57-FREEZE-UNKNOWN` | S16 + `parameter_status: null` | `established` | 未知 | A8：`data-state='research_baseline_not_frozen'`，横幅「冻结状态未知 — 按未冻结展示，不构成入场依据。」 |

来源样本 sha256（README 照录，证明输出未被改写）：

```
S20-invalidation-rescan-second-setup  bd9e656864c8b8accfdaa4b177a98a80881f86310832015ab5e9ecd169e0cc50
S11-no-macd-rsi-volume-satisfied      573df4c92687c37177f8dfbd008ba5adaba961d0769d32ecacb7df5ba86044be
S16-fib-wait12-trigger                268be7ceadff94be6b93f4284390d80ec8f7229bcb02645b19e2eec4517d8535
S17-invalidation-wait-timeout-13      9c03c27c96bf9b395b648edfd14ce0f79880f24b5dbeb9408b255f94fc8f1963
S21-entry-risk-stop-too-wide          217cb536ac2919c01aac280e7c43caad18978b0178066560182c95640d1f7945
```

`[契约]` 测试必须断言：5 条真实样本的 `record.output`（`S57-FROZEN-OWNER` 只允许 `parameter_status` 不同）与 `output/issue-55/samples/sample-<X>.json` 的 `output` 深相等；变异样本除覆盖字段外与 `S57-S16`/`S57-S11` 深相等。样本中的 `record.context` 统一 `{instId:'BTC-USDT', bar:'5m', instrument_provenance:'synthetic_fixture', kline_jump:'preview_only'}`（`S57-NOT-RUN` 例外，见上表）。

**样本选择（G-07 演示入口）**：`TRADEKEEL_SIGNAL_SAMPLE=<record_id>` 启动桌面端；缺省 `S57-S16`；未知值回落默认并记 `info` 日志（含 requested/selected，不含凭证类值）。界面**不提供**样本下拉或冻结开关。验收按样本表逐个重启实测，样本表同时写入 `output/issue-57/SAMPLES.md`。

---

## 6. 展示派生与文案（`signal-presentation.ts`）

新增 `apps/desktop/src/trade/signal-presentation.ts`（纯 TS，只 import `./signal-evidence-contract` 与 `./strategy-b-v01` 类型；禁 node/electron/外部 URL/fetch）。**派生是单一纯函数**，渲染层只消费结果。

### 6.1 `deriveSignalVerdict(record): { verdict, headline, subline, tone, inconsistency?: string }`

顺序固定（先命中先定）：

0. **结构防御**：`observation !== null` 但 `(signal !== null || state !== 'waiting_trigger')` → `unknown` + inconsistency「数据不一致：等待观测与回放状态冲突，按未成立展示」。
1. `rejection_reason !== null` → `rejected`（主句「已拒绝：{码中文名}」，副行「领域拒单码 `{code}` · §9.2 {分组}」，tone `bad`）。
2. `signal !== null`：若 `macd_divergence == null || satisfied !== true` → `unknown` + inconsistency「数据不一致：信号记录与硬条件结论冲突，按未成立展示」；否则 → `established`（主句「满足入场条件：已触发」，副行「{state 中文} · 触发收盘 {trigger_close_time}」；`conclusion==='NOT RUN'` 时副行追加「回放未运行：{not_run_reasons 原文，; 分隔}」，tone `ok`）。
3. `state==='invalidated' || (signal===null && invalidation!==null)` → `invalidated`（主句「已失效（非拒单）：{失效类型中文}」，副行「{time} · bar {bar} · 根序号 {bar_index}」，tone `idle`）。
4. `signal===null && state==='waiting_trigger'` → `waiting`（tone `warn`），主句三选一：
   a. `decision_reasons` 含 `no_macd_divergence` →「未成立 · 无 MACD 背离（硬条件未满足）→ 不可入场」；
   b. 否则 `observation?.macd_divergence?.satisfied === true` →「等待触发：证据齐备，待收盘穿越 23.6% 阈值（不可提前入场）」；
   c. 否则 →「尚未成立：等待中」。
   副行：其余过程原因中文（逗号分隔；无则「暂无其他原因」）；b 情形追加「确认后第 1–12 根 5m 内仅收盘穿越有效；未触发前不可入场。」
5. 以上皆不中且 `conclusion==='NOT RUN'` → `not_run`（主句「未运行：无信号结论」，副行 `not_run_reasons` 原文，tone `idle`）。
6. 其他 → `unknown`（主句「状态未知（按未成立展示）」，副行「输出字段不完整或状态未识别」，tone `idle`）。

约束：`decision_reasons` 永不参与「已满足/未满足」判定，只作 R3 汇总；`signal != null` 时以 `macd_divergence.satisfied` 为准；`established` 不代表可交易，结论带右固定行「只读记录 · 展示层不替代后端准入与冻结门」。

### 6.2 `deriveFreezeState(status): { dataState, variant, badge, banner, refText }`

| 输入 | dataState | variant | badge |
|---|---|---|---|
| `null/undefined` / 未知 state / `frozen` 矛盾（`owner_confirmed` 但 `frozen!==true`；或 `pending` 但 `frozen===true`） | `research_baseline_not_frozen` | `unknown` | 「冻结状态未知 · 按未冻结」 |
| `state==='owner_confirmed' && frozen===true` | `owner_confirmed` | `frozen` | 「owner 已确认 · 已冻结」 |
| `state==='pending_owner_decision' && frozen===false` | `research_baseline_not_frozen` | `pending` | 「研究快照 · 未冻结」 |

横幅三句照设计 §9.3 固定文案（refText：ref 为 null →「未提供决定引用」；`http(s)` URL → 可点击外链；否则纯文本）。横幅与页脚徽章同一函数、同一 `data-state`，不得一处「已冻结」一处「未冻结」。

### 6.3 词典与缺项

- `REJECTION_LABELS`：29 码（设计附录 A 逐条；分组仅 `风险`/`权限·范围`/`时间·数据`/`执行`；`docQuote` 照附录 A 的 `*`；特殊注记照 §4.2 五句）。`[契约]` 测试断言键集合与 `t2-execution-contract.md §9.2` 的 29 码完全一致，每个码有 group/label/docQuote，未知码走 fallback。
- `DECISION_REASON_LABELS`：12 个 `BDecisionReason`（附录 B 拟译）；未知值显示原文，不丢不译。
- `STATE_LABELS`(7)、`GRADE_LABELS`(4)、`INVALIDATION_LABELS`(3)、`ZONE_SOURCE_LABELS`(4)、方向/背离（`long/short`、`bottom/top`）照 §9.2。
- `isMissing(value)`：`null`/`undefined`/`''`/非有限 number → true。缺项固定「缺项 · 不可计算」+「数据不足或不可计算」。绝不把 `0` 当缺项、绝不把缺项当 0。
- 固定说明文案照 §9.3 逐字；「规则参考位，非收益承诺」「辅助 · 不单独构成入场条件」「失效是规则内的时间/条件终止，不是风险拒单（§9.2）」。

---

## 7. 界面结构与落位

- `apps/desktop/src/renderer/index.html`：`<main>` 内**第一个** panel：`<section class="panel" id="signal-evidence-panel" aria-labelledby="signal-evidence-heading">`；静态骨架含 id：`signal-evidence-heading`（标题「策略 B 信号证据（只读）」）、`signal-evidence-record-id`、`signal-freeze-banner`、`signal-verdict`、`signal-trigger`、`signal-evidence-stack`、`signal-reasons`、`signal-version`、`signal-evidence-status`（loading/empty/error + 重试按钮）。不新增路由与窗口。
- `apps/desktop/src/renderer/signal-evidence.ts`：面板渲染（身份行 → 冻结横幅 → 结论带 → 触发与时效 → D1–D5 → R1–R6 → 版本条），`renderSignalEvidence(record)` + `setSignalEvidenceStatus(...)`；`renderer.ts` 在 `bootstrap()` 调 `api.getSignalEvidence()` 一次，loading/error/retry 三态，不订阅推送、不随 trade 快照刷新、不做写操作。
- `apps/desktop/src/renderer/renderer.css`：只加 §7.2 语义别名（值指向既有基础色）与面板样式；不新增 hex、字体、图表库；920px 容器，≥860 两列 / <860 单列；状态 = 图标 + 文字 + 颜色；焦点环 2px `--accent`。
- 组件语义照设计 §8（`SignalIdentityHeader`/`ParameterFreezeBar`/`VerdictStrip`/`TriggerValidityCard`/`EvidenceItem` 含 D1–D5/`ReasonSection` R1–R6/`SignalGradeRow`/`RuleTraceDetails`）；文件名与拆分由 FrontendBot 定，用户可见 id 与文案按本节与 §6 固定。
- **回查**：每个时点一个 `<button>`（文案「回查 K 线 · YYYY-MM-DD HH:mm UTC」，`aria-label` 含周期）。点击在同位置展开只读预览：
  `回查目标：{instId}（合成样本标的） · {bar} · {YYYY-MM-DD HH:mm} UTC`（`instrument_provenance='market_data'` 时不加「合成样本标的」括注）
  `查询参数：start={openTime} end={openTime+1 根} only_closed=true`（5m=300s、1h=3600s、1d=86400s；zone 证据用 `zone.timeframe`）。
  不请求网络；缺 `instId`/`bar`/宿主能力 → 按钮 `disabled` + 邻近「不可回查：缺少标的或周期」。
- 条件清单固定 8 行（触及关键位/关键区内已确认极值/MACD 背离（硬条件）/RSI 背离（辅助）/量能走弱（辅助）/等待触发（1–12 根）/收盘穿越 23.6% 阈值/后端入场准入），四态图标 ✓/✗/◌/·（等待 ◐）。等待态无 observation 时第 1–7 行一律「· 尚无记录」，不用 `decision_reasons` 反推。
- 距离/有效期文案：`距 23.6% 阈值还差 {distance_to_trigger}（{distance_ratio}%）`；已触发 `已穿越阈值（触发收盘 {close}）`；缺 observation「不可计算（后端尚未提供）」；`第 {wait_bar_index} 根 / 共 12 根 · 剩余 {remaining_bars} 根`；到期「最后可触发根 {expires_at}」；时间一律 UTC `YYYY-MM-DD HH:mm UTC`。

---

## 8. 写入白名单与施工顺序

单分支、单工作区，先 BackendBot，后 FrontendBot（Frontend 依赖 §2 类型与 catalog 已落盘）。**白名单外文件一律不改**；`output/issue-55/*`、`output/issue-56/*`、`OWNER-DECISION.json`、`docs/adr`、`docs/requirements`、`AGENTS.md`、`GLOSSARY.md` 禁改。

**阶段 1 — BackendBot**（从 `b8fd3a90` 新开子 worktree）

| 文件 | 动作 |
|---|---|
| `apps/desktop/src/trade/signal-evidence-contract.ts` | 新增（仅类型，§2 原文） |
| `apps/desktop/src/trade/signal-evidence-catalog.ts` | 新增（11 样本，§5） |
| `apps/desktop/src/main/signal-evidence-session.ts` | 新增（session + env 解析） |
| `apps/desktop/src/main/ipc-manifest.ts` | 改（§4 一行 + 类型映射） |
| `apps/desktop/src/main/host-ipc.ts` | 改（handler + 可选注入） |
| `apps/desktop/src/preload/host-api.ts` | 改（`getSignalEvidence`） |
| `apps/desktop/src/preload/preload.ts` | 仅当 bridge 组装需要时 |
| `apps/desktop/src/main/index.ts` | 改（构造 session 并注入） |
| `docs/architecture/desktop-ipc-contract.md` | 改（§3/§5/§10.5；ArchBot 复审后定稿） |
| `apps/desktop/test/ipc-manifest.test.mjs` | 改（扩列，不删断言） |
| `apps/desktop/test/preload-contract.test.mjs` | 改（方法路由） |
| `apps/desktop/test/host-ipc.test.mjs` | 改（三例） |
| `apps/desktop/test/signal-evidence-session.test.mjs` | 新增 |
| `apps/desktop/test/signal-evidence-catalog.test.mjs` | 新增（catalog↔JSON↔issue-55 output 深相等） |
| `output/issue-57/CONTRACT-v1.md` | 新增（本契约逐字） |
| `output/issue-57/README.md`、`SAMPLES.md` | 新增（来源 sha256、样本表、env 表） |
| `output/issue-57/samples/*.json`、`generate-samples.mjs` | 新增（生成物，勿手改） |

**阶段 2 — FrontendBot**（同一 worktree/branch，承接阶段 1 head）

| 文件 | 动作 |
|---|---|
| `apps/desktop/src/trade/signal-presentation.ts` | 新增（§6 纯函数 + 词典） |
| `apps/desktop/src/renderer/signal-evidence.ts` | 新增（§7 面板） |
| `apps/desktop/src/renderer/renderer.ts` | 改（加载一次 + 三态） |
| `apps/desktop/src/renderer/index.html` | 改（§7 骨架） |
| `apps/desktop/src/renderer/renderer.css` | 改（语义别名 + 面板样式） |
| `apps/desktop/test/signal-presentation.test.mjs` | 新增（verdict 优先级、冻结派生、词典、缺项） |
| `apps/desktop/test/renderer-signal-evidence.test.mjs` | 新增（11 样本真渲染断言 A1–A10） |
| `output/issue-57/UI-CHECKS.md`、`TEST-RESULTS.md`、`screenshots/*.png` | 新增 |

分阶段提交（阶段 1 一个 commit、阶段 2 一个 commit，均说明改哪些文件/实现什么/如何验证）；阶段 1 完成后 BackendBot 先跑 `npm run typecheck && npm test` 自证，再交 FrontendBot 接手，**不得**由 BackendBot 收尾前端文件。

---

## 9. 验收（A1–A10 → 自动化断言）

测试文件与断言（全部在 `apps/desktop/test/`，`node --test`）：

| ID | 断言（可观察） | 落点 |
|---|---|---|
| A1 | `S57-S16` 渲染后 DOM 含：`前一 UTC 日低点`、`1d`、`2026-01-01 00:00 UTC`、`2026-01-02 00:00 UTC`、`94.50000000`、`2.00000000`、`94.00000000`–`95.00000000`；前后极值 `dif` 4 位小数（`-0.8969`/`-0.8094`，`title` 留原串）、`price_condition`/`dif_condition` 满足、RSI `14.3241`/`14.6480`、量 `1000.00000000`/`900.00000000`、阈值 `94.57820000`、`close 94.6000`、`01:45 UTC`/`01:50 UTC`、`wait_bar_index 12`；每个有值时点至少一个回查按钮 | renderer-signal-evidence |
| A2 | 点 `zone.confirm_time` 回查 → 预览含 `1d`、`start=2026-01-02T00:00:00Z`、`end=2026-01-03T00:00:00Z`；点 `trigger_open_time` → `5m`、`start=2026-01-02T01:45:00Z`、`end=2026-01-02T01:50:00Z`；`S57-NOT-RUN` 回查按钮 `disabled` 且有「不可回查：缺少标的或周期」 | 同上 |
| A3 | `S57-OBS` DOM 含 `距 23.6% 阈值还差 0.3782（0.3999%）`、`第 6 根 / 共 12 根 · 剩余 6 根`、`最后可触发根 2026-01-02 01:45 UTC`；`S57-S11` 含「不可计算（后端尚未提供）」且不含 `0` 距离 | 同上 |
| A4 | `S57-S11` 结论带主句含「无 MACD 背离（硬条件未满足）→ 不可入场」；全页无「已触发」「满足入场条件」「可入场」正向字样；RSI/量满足不以 ✓ 呈现为入场依据（条件清单标「辅助」） | 同上 |
| A5 | `S57-MISSING`：出现 ≥2 次「缺项 · 不可计算」；对应值单元不含 `0`/`—`/空串；无胜率/概率字样 | 同上 |
| A6 | `S57-S17`：R2 标题「失效原因（过程原因 · 非拒单）」，类型「等待超时（12 根 5m 内未触发）」，`01:50 UTC`、`01:45 UTC`、`309`；无 R1 | 同上 |
| A7 | `S57-S21`：R1 标题「拒单原因（领域码 · §9.2）」、`risk_stop_too_wide`、分组「风险」、中文「止损距离过宽」；R3 标题「过程 / 决策原因（汇总 · 非拒单 · 非当前状态判定）」；R1/R3 不同容器 | 同上 |
| A8 | `S57-S16`（pending）/`S57-FROZEN-OWNER`/`S57-FREEZE-UNKNOWN` 三态横幅、页脚徽章与 `data-state` 一致；全页按钮集合仅含回查/重试/原生 summary，无下单类词 | 同上 + presentation 单测 |
| A9 | 11 样本逐个渲染无异常；`S57-CONFLICT` 出现「数据不一致：信号记录与硬条件结论冲突，按未成立展示」且无「满足入场条件」；catalog/JSON/issue-55 output 深相等 | catalog 测试 + renderer |
| A10 | 全页文本不含 `胜率|收益率|概率|期望|置信度|评分|已验证最优|已批准默认|推荐参数|买入建议`；DOM 无 button 文本匹配 `买|卖|下单|平仓|撤单|确认入场|提交委托` | 同上 |

另（`signal-presentation.test.mjs`）：verdict 六种取值全覆盖，含 S20 优先级、S34 场景（构造 `rejection_reason='protection_unconfirmed' + entry_reconciled` → `rejected`）、观察误用 → `unknown`；冻结映射 4 分支；词典键集合 = 29/12/7/4/3/4；`isMissing` 边界。

**人工验收**：PMBot 指派界面验收角色，按 `output/issue-57/SAMPLES.md` 用 `TRADEKEEL_SIGNAL_SAMPLE` 逐样本实看 A1–A10；自动化断言通过不等于人工 A1–A10 通过，二者都需记录在 `UI-CHECKS.md`。本轮候选人在 PMBot 指定，ArchBot 不代替。

---

## 10. 证据落位（REQ-G-06）

```
output/issue-57/
  CONTRACT-v1.md
  README.md          # 基线、来源 sha256、env 表、命令
  SAMPLES.md         # 11 样本：record_id/来源/期望 verdict/核对点
  samples/           # 12 个 SignalEvidenceRecord JSON（生成物）
  samples/generate-samples.mjs
  UI-CHECKS.md       # A1–A10 人看记录 + 截图索引（FrontendBot）
  screenshots/       # 至少 7 张：S16 / S11 / S17 / S21 / OBS / FROZEN-OWNER / FREEZE-UNKNOWN
  TEST-RESULTS.md    # 命令、全绿输出、测试计数、扫描结果、断网运行、已知缺口
```

`TEST-RESULTS.md` 必含：`npm run typecheck`、`npm test`（含 build + 全量 node --test + `scan:ipc`/`scan:storage`/`scan:trade`）、`npm run evidence:marker` 结果；基线/新增测试数对比；`git diff --stat` 与白名单核对结论；断网启动一次（无网络请求、无新通道外呼）；已知缺口仅允许：K 线预览非实图（G-02 后续票）、中文释义为拟译（G-05）。

---

## 11. 冻结、独立复核与合并

1. BackendBot 阶段 1 完成 → 自测通过 → 汇报（原派单回复渠道）→ FrontendBot 在同一 worktree 接手阶段 2。
2. FrontendBot 完成 → 全量自测通过 → 汇报 head/tree。
3. **ArchBot 冻结**：记录 base `b8fd3a90`、新 head 与新 tree、`git diff --stat` 与白名单逐文件核对（含 docs 文档复审）。
4. **ReviewBot 独立复核**（不看实现者结论，自己重跑）：白名单零越界；§2/§4/§5 契约逐条；catalog↔JSON↔issue-55 output 深相等；`deriveSignalVerdict` 优先级；A1–A10 断言真实存在且通过；扫描与标记 0；无网络/无写通道/无交易控件；输出：`AUDIT_VALID` 或带缺陷清单。
5. `AUDIT_VALID` 后 ArchBot 回报 PMBot（含 head/tree/证据路径）；PMBot 建 PR、**merge commit** 合并（不 squash、不 rebase）、删远端分支、关闭 #57；合并强制前通知 PMBot 的既有纪律照旧。ArchBot 不建 PR、不合并、不删分支、不关闭票。
6. 契约引起反复失败时先改契约（本文件升版本、记变更理由），再恢复施工；不静默降级验收。

---

## 12. 待决与后续（不阻断本票）

| 项 | 现状 | 处理 |
|---|---|---|
| G-05 权威中文释义 | 设计附录 A 为拟译；文档原句仅 13 个带 `*` | 界面始终 `码原文` 为主；权威表发布后另立票只改词典，不动结构 |
| G-02 K 线实图 | 本票仅只读预览；仓库无 K 线视图/路由/图表库 | PMBot 2026-12-23 决定（msg_8fc61d96c729）：**不另立后续票**，按本契约保持范围不变（回查只作面板内只读预览，不新增路由/图表）；本票不预先实现 |
| observation 实际来源 | 本票样本为构造示意（`S57-OBS`），真实回放暂不产出 observation | 后续票由 BackendBot 在回放/落盘侧产出并替换样本；界面无需改动 |
| #58 账本 | 无交叉 | 账本若要引用信号记录，另开契约；本票不预埋 |

---

## 13. 变更记录

| 版本 | 日期 | 变更 | 理由 |
|---|---|---|---|
| v1 | 2026-12-23 | 初版：G-01…G-07 定死、数据/IPC 契约、样本、派生与文案、白名单、A1–A10 断言、证据落位、冻结与复核流程 | 消费设计规范 v1.0，交实现分流 |
| v1.1 | 2026-12-23 | 勘误：正文「12 条样本」改为 11 条（与 §5 表一致；不增补第 12 条）；BackendBot 阶段 1 已按 11 条实现（head da5a1f2，11 个 sample-S57-*.json） | 阶段 1 汇报指出契约内部不一致；ArchBot 复核确认以 §5 表为准，不改数据范围 |
