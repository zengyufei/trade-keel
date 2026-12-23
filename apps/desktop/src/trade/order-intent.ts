/**
 * 订单意图幂等与超时查单（REQ-T2-08；契约 §3、§6、§8、§9.2）。
 *
 * 目标（契约 §6「订单意图状态机」+ 产品方案 §5「下单超时不能直接重发」）：
 * 1. **每个意图一个可追溯的唯一客户端标识**：标识形态 `intent_<mode>_<account_id>_<ulid>`，
 *    作用域天然含模式 / 账户；重复提交同一 `client_intent_id` **返回既有意图，不新建订单**。
 * 2. **超时只查单 / 查成交**：提交超时、回报延迟、重复回报三条路径都只做
 *    「查订单 → 查成交 → 对账 → 推进意图状态」，**任何路径都不重新提交**。
 * 3. **重启后识别已有意图与已确认结果**：意图行、订单行、成交行都落库；
 *    重启后同一 `client_intent_id` 仍然映射到同一意图，不重复下单、不重复记账。
 * 4. **状态不明时保持占用且状态可解释**：意图停在 `unknown`，占用不释放，
 *    历史里留下「哪一步、什么时间、什么原因码」。
 *
 * 三条硬纪律：
 *
 - **不盲目重发**：本模块**没有**任何「重新提交」的入口。`submit` 遇到已存在的意图
   直接返回既有意图（`duplicate_intent`），连提交端口都不调用。
 - **纯 TypeScript**：不 import Electron / Node API，不读时钟、不用随机数、
   不联网（契约 §1，`scripts/scan-trade-boundary.mjs` 静态锁定）。
   时间由调用方显式传入，因此同一输入重复运行结果一致。
 - **不改既有表结构**：意图落在 #20 已建的 `order_intents`
   （`mode` / `account_id` / `client_intent_id` / `state` / `payload` /
   `created_at` / `updated_at`）上，`state` 存契约 §6 的意图状态，
   `payload` 存脱敏后的意图明细与状态历史。**不新增迁移、不改既有列语义**
   （契约 §8「与 #20 的边界」）。
 *
 * 本模块**不做**价格、费率与风险额度判定：意图携带的 `reserved_risk` 由调用方
 * 直接传入（#37 尺寸结果），本模块原样保存、按状态计算占用，不反算、
 * 不复制任何 `R_trade` / `+nR` / 扣费保本价公式（契约 §7.3 的原语在
 * `r-trade.ts`，本票不触及）。
 */

import { Decimal } from './decimal';
import { TradeError, isTradeError } from './errors';
import { InstrumentAuthorization, type AuthorizationRejection } from './instrument-authorization';
import { assertScope, makeScope, type TradeScope } from './modes';
import { TradeRepository } from './repository';
import type {
  FillRow,
  OrderRow,
  TradeSqlPort,
  TradeSqlValue,
} from './repository';

// ============================================================ 标识（契约 §3）

/** 契约 §3 冻结的意图标识前缀。 */
export const CLIENT_INTENT_ID_PREFIX = 'intent';

/** 客户端订单标识前缀（由意图标识派生，保证「一个意图最多一个订单」）。 */
export const CLIENT_ORDER_ID_PREFIX = 'ord';

/**
 * 标识后缀（契约写的是 ULID）。
 *
 * 取 `[0-9A-Za-z]{6,64}`：ULID 落在该集合内，同时允许调用方自带的稳定后缀。
 * 后缀**不含** `_`，因此 `intent_<mode>_<account_id>_<suffix>` 可以按**最后一个**
 * `_` 唯一切分——`account_id` 自身含 `_` 也不会歧义。
 */
const INTENT_SUFFIX_PATTERN = /^[0-9A-Za-z]{6,64}$/;

/** 完整意图标识形态：`intent_<mode>_<account_id>_<suffix>`。 */
export const CLIENT_INTENT_ID_PATTERN =
  /^intent_(sandbox|demo|live)_(.+)_([0-9A-Za-z]{6,64})$/;

export interface ParsedClientIntentId {
  readonly mode: string;
  readonly account_id: string;
  readonly suffix: string;
}

/** 解析意图标识；形态非法时抛参数层错误。 */
export function parseClientIntentId(clientIntentId: string): ParsedClientIntentId {
  const matched = CLIENT_INTENT_ID_PATTERN.exec(clientIntentId);
  if (matched === null) {
    throw new TradeError(
      'trade_invalid_argument',
      '意图标识必须是 intent_<mode>_<account_id>_<ulid> 形态',
      {
        client_intent_id_length:
          typeof clientIntentId === 'string' ? clientIntentId.length : 0,
      },
    );
  }
  const mode = matched[1];
  const accountId = matched[2];
  const suffix = matched[3];
  if (mode === undefined || accountId === undefined || suffix === undefined) {
    throw new TradeError('trade_invalid_argument', '意图标识解析失败', {
      client_intent_id_length:
        typeof clientIntentId === 'string' ? clientIntentId.length : 0,
    });
  }
  return { mode, account_id: accountId, suffix };
}

/** 构造意图标识；后缀形态非法时抛参数层错误。 */
export function makeClientIntentId(scope: TradeScope, suffix: string): string {
  const bound = makeScope(scope.mode, scope.account_id);
  if (!INTENT_SUFFIX_PATTERN.test(suffix)) {
    throw new TradeError('trade_invalid_argument', '意图标识后缀必须是 6~64 位字母数字', {
      suffix_length: typeof suffix === 'string' ? suffix.length : 0,
    });
  }
  return `${CLIENT_INTENT_ID_PREFIX}_${bound.mode}_${bound.account_id}_${suffix}`;
}

/**
 * 校验意图标识属于给定命名空间。
 *
 * 标识里嵌的模式 / 账户与作用域不一致时按**跨命名空间**拒绝
 * （`trade_scope_violation`），不是普通参数错误：这是隔离边界，不是格式问题。
 */
export function assertClientIntentId(scope: TradeScope, clientIntentId: string): void {
  const parsed = parseClientIntentId(clientIntentId);
  if (parsed.mode !== scope.mode || parsed.account_id !== scope.account_id) {
    throw new TradeError('trade_scope_violation', '意图标识的模式或账户与当前命名空间不一致', {
      expected_mode: scope.mode,
      actual_mode: parsed.mode,
      account_id_length: parsed.account_id.length,
    });
  }
}

/** 由意图标识派生客户端订单标识（同一意图恒得同一订单标识）。 */
export function makeClientOrderId(clientIntentId: string): string {
  const parsed = parseClientIntentId(clientIntentId);
  return `${CLIENT_ORDER_ID_PREFIX}_${parsed.suffix}`;
}

// ================================================== 意图状态机（契约 §6）

/**
 * 契约 §6 冻结的意图状态。
 *
 * ```
 * draft → risk_rejected
 * draft → awaiting_submit → submitted → acknowledged → partially_filled → filled
 * submitted | acknowledged → unknown → reconciled_filled | reconciled_canceled | reconciled_partial
 * awaiting_submit | submitted | acknowledged → cancel_pending → canceled
 * 任何未入场状态 → expired
 * 已入场状态 → position_managed
 * ```
 */
export const ORDER_INTENT_STATES = [
  'draft',
  'risk_rejected',
  'awaiting_submit',
  'submitted',
  'acknowledged',
  'partially_filled',
  'filled',
  'unknown',
  'reconciled_filled',
  'reconciled_canceled',
  'reconciled_partial',
  'cancel_pending',
  'canceled',
  'expired',
  'position_managed',
] as const;

export type OrderIntentState = (typeof ORDER_INTENT_STATES)[number];

/**
 * 合法迁移图。
 *
 * 契约 §6 允许一次全成从 `submitted` 或 `acknowledged` 进入 `filled`。
 *
 * `unknown` **不可** `expired`：§6 给 `unknown` 的后继只有三个 `reconciled_*`，
 * 且「状态不明时保持占用」要求占用不能因为超时被悄悄释放。
 */
export const ORDER_INTENT_TRANSITIONS: Readonly<
  Record<OrderIntentState, readonly OrderIntentState[]>
> = {
  draft: ['risk_rejected', 'awaiting_submit', 'expired'],
  risk_rejected: [],
  awaiting_submit: ['submitted', 'cancel_pending', 'expired'],
  submitted: [
    'acknowledged',
    'filled',
    'unknown',
    'cancel_pending',
    'expired',
  ],
  acknowledged: ['partially_filled', 'filled', 'unknown', 'cancel_pending', 'expired'],
  partially_filled: ['filled', 'position_managed'],
  filled: ['position_managed'],
  unknown: ['reconciled_filled', 'reconciled_canceled', 'reconciled_partial'],
  reconciled_filled: ['position_managed'],
  reconciled_canceled: [],
  reconciled_partial: ['position_managed'],
  cancel_pending: ['canceled'],
  canceled: [],
  expired: [],
  position_managed: [],
};

export function isOrderIntentState(value: string): value is OrderIntentState {
  return (ORDER_INTENT_STATES as readonly string[]).includes(value);
}

export function canTransitionIntent(from: OrderIntentState, to: OrderIntentState): boolean {
  return ORDER_INTENT_TRANSITIONS[from].includes(to);
}

/** 迁移非法时抛参数层错误（调用方应改口径，而不是绕过状态机）。 */
export function assertIntentTransition(from: OrderIntentState, to: OrderIntentState): void {
  if (!canTransitionIntent(from, to)) {
    throw new TradeError('trade_invalid_argument', '订单意图状态迁移不在契约 §6 的合法图内', {
      from,
      to,
    });
  }
}

/**
 * 求最短迁移路径（含起点与终点）。
 *
 * 邻接表按声明顺序展开，因此同一对状态的结果唯一、可复算。
 * 无路可走时返回 `null`（例如 `filled → partially_filled` 的状态倒退）。
 */
export function findIntentTransitionPath(
  from: OrderIntentState,
  to: OrderIntentState,
): OrderIntentState[] | null {
  if (from === to) {
    return [];
  }
  const visited = new Set<OrderIntentState>([from]);
  const queue: OrderIntentState[][] = [[from]];
  while (queue.length > 0) {
    const path = queue.shift() as OrderIntentState[];
    const tail = path[path.length - 1] as OrderIntentState;
    for (const next of ORDER_INTENT_TRANSITIONS[tail]) {
      if (visited.has(next)) {
        continue;
      }
      const nextPath = [...path, next];
      if (next === to) {
        return nextPath;
      }
      visited.add(next);
      queue.push(nextPath);
    }
  }
  return null;
}

// ================================================== 领域码（契约 §9.2）

/**
 * 本模块用到的**契约内**领域码（§9.2），不自造同义拼写：
 * - `duplicate_intent`：重复请求命中既有意图（未新建订单）；
 * - `intent_expired`：触发收盘到提交 ≥ 30 秒（§6 的 30 秒提交窗口）；
 * - `unknown_state_reconcile_required`：状态未知，需查单 / 查成交后人工核对；
 * - `exchange_rejected`：提交被拒（模拟撮合或交易所拒单）。
 */
export type OrderIntentReasonCode =
  | import('./account-risk').AccountRiskRejection
  | AuthorizationRejection['reason_code']
  | 'risk_trading_disarmed'
  | 'duplicate_intent'
  | 'intent_expired'
  | 'unknown_state_reconcile_required'
  | 'exchange_rejected'
  | 'risk_budget_exhausted'
  | 'risk_insufficient_balance'
  | 'stale_market_data';

// ================================================== 意图明细（payload）

/** 意图明细：落在 `order_intents.payload`（JSON 文本）里，**只放脱敏业务字段**。 */
export interface OrderIntentPayload {
  /** 来源：`sandbox_sim` / `strategy_a` / `manual`。 */
  readonly source: string;
  /** 策略版本（手工单为 null）。 */
  readonly strategy_version: string | null;
  /** 关联请求标识（REQ-G-05 的 `request_id`）：审计与排障时对得上。 */
  readonly request_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: string;
  readonly order_type: string;
  readonly limit_price: string | null;
  readonly quantity: string;
  readonly reduce_only: boolean;
  /** 该意图占用的计划风险额（调用方按 #37 尺寸结果传入，本模块原样保存）。 */
  readonly reserved_risk: string;
  /** 触发收盘时间（RFC3339 UTC）。 */
  readonly trigger_close_at: string | null;
  /** 提交截止（触发收盘 + 30 秒，契约 §6）。 */
  readonly deadline_at: string | null;
  /** 已处理过的回报标识（去重键，防止重复回报二次记账）。 */
  readonly applied_reports: readonly string[];
  /** 状态历史：哪一步、什么时间、什么原因码。 */
  readonly history: readonly OrderIntentHistoryEntry[];
  readonly reconciled_order?: ReconciledOrder;
  readonly submit_ack?: VerifiedSubmitAck;
}

interface ReconciledOrder {
  readonly quantity: string;
  readonly filled_quantity: string;
  readonly terminal: boolean;
}

export interface OrderIntentHistoryEntry {
  readonly state: string;
  readonly at: string;
  readonly reason_code: string | null;
  readonly note: string | null;
}

// ================================================== 读模型

/** 意图的对外读模型。 */
export interface OrderIntentReport {
  readonly client_intent_id: string;
  readonly mode: string;
  readonly account_id: string;
  readonly state: OrderIntentState;
  /** 当前状态的原因码（没有则为 null）。 */
  readonly reason_code: OrderIntentReasonCode | null;
  readonly source: string;
  readonly strategy_version: string | null;
  readonly request_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: string;
  readonly order_type: string;
  readonly quantity: string;
  /** 计划风险额（原始值）。 */
  readonly reserved_risk: string;
  /** 当前仍被该意图占用的金额。 */
  readonly occupied_risk: string;
  /** 占用是否仍然保留（状态不明 / 未终结时为 true）。 */
  readonly occupancy_retained: boolean;
  /** 敞口是否已移交持仓管理。 */
  readonly exposure_handover: boolean;
  readonly trigger_close_at: string | null;
  readonly deadline_at: string | null;
  readonly applied_report_count: number;
  readonly history: readonly OrderIntentHistoryEntry[];
  readonly submit_ack?: VerifiedSubmitAck;
  readonly created_at: string;
  readonly updated_at: string;
}

/** 意图的占用口径。 */
export interface IntentOccupancy {
  readonly occupied_risk: string;
  /** 状态不明或尚未终结 → 占用保留。 */
  readonly retained: boolean;
  /** 已成交 → 敞口移交持仓，意图层面不再占用。 */
  readonly handover: boolean;
}

/** 仍然占用资金的状态（订单可能在途、可能已成交但未确认）。 */
const OCCUPYING_STATES: readonly OrderIntentState[] = [
  'draft',
  'awaiting_submit',
  'submitted',
  'acknowledged',
  'partially_filled',
  'unknown',
  'cancel_pending',
];

/** 已成交、敞口移交持仓的状态。 */
const HANDOVER_STATES: readonly OrderIntentState[] = [
  'partially_filled',
  'filled',
  'reconciled_filled',
  'reconciled_partial',
  'position_managed',
];

/**
 * 意图占用口径。
 *
 * - **状态不明（`unknown`）→ 占用保留**：这是本票的核心约束之一
 *   （契约 §6「回报未知先查单/查成交，风险继续占用」）。
 * - 已对清的成交移交持仓，剩余订单风险持续占用，直至终结且对清。
 * - 其余终态（拒单 / 到期 / 已撤销）→ 释放。
 */
export function intentOccupancy(
  state: OrderIntentState,
  reservedRisk: string,
  evidence?: ReconciledOrder,
): IntentOccupancy {
  const amount = Decimal.parse(reservedRisk);
  if (evidence !== undefined) {
    const quantity = Decimal.parse(evidence.quantity);
    const filled = Decimal.parse(evidence.filled_quantity);
    const remaining = quantity.subtract(filled);
    const retained = !evidence.terminal && remaining.isPositive();
    return {
      occupied_risk: retained ? amount.multiply(remaining).divide(quantity, 'ceil').toString() : Decimal.ZERO.toString(),
      retained,
      handover: filled.isPositive(),
    };
  }
  if (state === 'partially_filled' || state === 'reconciled_partial') {
    return { occupied_risk: amount.toString(), retained: true, handover: false };
  }
  if (HANDOVER_STATES.includes(state)) {
    return { occupied_risk: '0.00000000', retained: false, handover: true };
  }
  if (OCCUPYING_STATES.includes(state)) {
    return { occupied_risk: amount.toString(), retained: true, handover: false };
  }
  return { occupied_risk: '0.00000000', retained: false, handover: false };
}

/** 作用域内的占用汇总（用于风控读数，不写 `risk_state`）。 */
export interface IntentOccupancySummary {
  readonly occupied_risk: string;
  readonly live_intent_count: number;
  readonly unknown_intent_count: number;
  readonly occupied_by_unknown_risk: string;
}

export function summarizeIntentOccupancy(
  intents: readonly OrderIntentReport[],
): IntentOccupancySummary {
  let occupied = Decimal.ZERO;
  let occupiedByUnknown = Decimal.ZERO;
  let liveCount = 0;
  let unknownCount = 0;
  for (const intent of intents) {
    const amount = Decimal.parse(intent.occupied_risk);
    occupied = occupied.add(amount);
    if (intent.occupancy_retained) {
      liveCount += 1;
    }
    if (intent.state === 'unknown') {
      unknownCount += 1;
      occupiedByUnknown = occupiedByUnknown.add(amount);
    }
  }
  return {
    occupied_risk: occupied.toString(),
    live_intent_count: liveCount,
    unknown_intent_count: unknownCount,
    occupied_by_unknown_risk: occupiedByUnknown.toString(),
  };
}

// ================================================== 持久化

/** `order_intents` 行（#20 建表，列名与语义不改）。 */
export interface OrderIntentRow {
  readonly mode: string;
  readonly account_id: string;
  readonly client_intent_id: string;
  readonly state: string;
  readonly payload: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const INTENT_COLUMNS = 'mode, account_id, client_intent_id, state, payload, created_at, updated_at';

/**
 * 意图存储：只碰 `order_intents` 一张表，另外提供「查单 / 查成交」的只读查询。
 *
 * - **命名空间绑定**：实例只服务一个 `(mode, account_id)`；写入前校验行自身的
 *   `mode` / `account_id`。
 * - **不新建表**：复用 #20 已建的 `order_intents`，因此本票**不需要迁移**。
 * - **查单 / 查成交**：超时对账只经这里读 `orders` 与 `fills`，不重新下单。
 */
export class OrderIntentStore {
  readonly authorization: InstrumentAuthorization;
  private readonly db: TradeSqlPort;
  private readonly boundScope: TradeScope;

  constructor(db: TradeSqlPort, scope: TradeScope) {
    this.db = db;
    this.boundScope = makeScope(scope.mode, scope.account_id);
    this.authorization = new InstrumentAuthorization(new TradeRepository(db, this.boundScope), this.boundScope);
  }

  get scope(): TradeScope {
    return this.boundScope;
  }

  assertScope(scope: TradeScope): void {
    assertScope(scope, this.boundScope);
  }

  private assertRowScope(row: { mode: string; account_id: string }): void {
    if (row.mode !== this.boundScope.mode || row.account_id !== this.boundScope.account_id) {
      throw new TradeError('trade_scope_violation', '写入行的命名空间与存储绑定不一致', {
        mode: this.boundScope.mode,
      });
    }
  }

  /** 读一条意图；不存在返回 undefined。 */
  find(clientIntentId: string): OrderIntentRow | undefined {
    return this.db.get<OrderIntentRow>(
      `SELECT ${INTENT_COLUMNS} FROM order_intents WHERE mode = ? AND account_id = ? AND client_intent_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, clientIntentId],
    );
  }

  /**
   * 建一行意图。
   *
   * 幂等：同一 `(mode, account_id, client_intent_id)` 只可能有一行
   * （#20 建表时的主键保证）。返回 `true` 表示本次**新建**，`false` 表示已存在。
   */
  insert(row: OrderIntentRow): boolean {
    this.assertRowScope(row);
    const result = this.db.run(
      `INSERT INTO order_intents (mode, account_id, client_intent_id, state, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id, client_intent_id) DO NOTHING`,
      [
        row.mode,
        row.account_id,
        row.client_intent_id,
        row.state,
        row.payload,
        row.created_at,
        row.updated_at,
      ],
    );
    return result.changes > 0;
  }

  /** 更新意图状态与明细。 */
  update(row: OrderIntentRow): void {
    this.assertRowScope(row);
    this.db.run(
      `UPDATE order_intents SET state = ?, payload = ?, updated_at = ? WHERE mode = ? AND account_id = ? AND client_intent_id = ?`,
      [
        row.state,
        row.payload,
        row.updated_at,
        row.mode,
        row.account_id,
        row.client_intent_id,
      ],
    );
  }

  /** 列出作用域内的意图（按创建时间升序）。 */
  list(state?: OrderIntentState): OrderIntentRow[] {
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    let sql = `SELECT ${INTENT_COLUMNS} FROM order_intents WHERE mode = ? AND account_id = ?`;
    if (state !== undefined) {
      sql += ' AND state = ?';
      params.push(state);
    }
    sql += ' ORDER BY created_at ASC, client_intent_id ASC';
    return this.db.all<OrderIntentRow>(sql, params);
  }

  // -------------------------------------------------- 查单 / 查成交（只读）

  /** 查单：按意图标识找它那一张订单（一个意图至多一张订单）。 */
  findOrderByIntent(clientIntentId: string): OrderRow | undefined {
    return this.db.get<OrderRow>(
      `SELECT mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at FROM orders WHERE mode = ? AND account_id = ? AND intent_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, clientIntentId],
    );
  }

  /** 查单：按客户端订单标识找订单。 */
  findOrderByClientOrderId(clientOrderId: string): OrderRow | undefined {
    return this.db.get<OrderRow>(
      `SELECT mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at FROM orders WHERE mode = ? AND account_id = ? AND client_order_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, clientOrderId],
    );
  }

  /** 查成交：某张订单已记录的成交（按成交时间升序）。 */
  listFillsByOrder(clientOrderId: string): FillRow[] {
    return this.db.all<FillRow>(
      `SELECT mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at FROM fills WHERE mode = ? AND account_id = ? AND client_order_id = ? ORDER BY filled_at ASC, fill_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id, clientOrderId],
    );
  }
}

// ================================================== 提交端口

/** 一次提交请求（交给提交端口执行）。 */
export interface IntentSubmitRequest {
  readonly scope: TradeScope;
  readonly client_intent_id: string;
  readonly client_order_id: string;
  readonly plan: IntentOrderPlan;
  /** 提交时刻（RFC3339 UTC），由调用方传入以保证可复算。 */
  readonly now: string;
}

/** 提交结果。 */
export type IntentSubmitAck =
  | {
      /** 提交已被受理。 */
      readonly status: 'accepted';
      /** 受理后的订单状态（`new` / `open` / `partially_filled` / `filled` / `canceled` / `rejected`）。 */
      readonly order_state: string;
      /** 已成交数量（十进制字符串）。 */
      readonly filled_quantity: string;
      readonly exchange_order_id: string | null;
    }
  | {
      /**
       * 提交超时（**回报丢失**，不是「订单不存在」）。
       *
       * 超时后**不得重发**：只能查单 / 查成交对账。
       */
      readonly status: 'timeout';
      readonly detail: string;
    }
  | {
      /** 提交被拒。 */
      readonly status: 'rejected';
      readonly reason_code: string | null;
    };

type VerifiedSubmitAck = Omit<Extract<IntentSubmitAck, { status: 'accepted' }>, 'status'>;

/** 提交端口：本票**只做本地模拟**，实现方由调用方注入（通常是 #27 的沙盘执行器）。 */
export interface IntentSubmitPort {
  submit(request: IntentSubmitRequest): IntentSubmitAck;
}

// ================================================== 意图计划

/** 一次意图要下的单（不含凭证、不含绝对路径）。 */
export interface IntentOrderPlan {
  readonly instId: string;
  readonly side: 'buy' | 'sell';
  readonly order_type: 'limit' | 'market';
  readonly limit_price: string | null;
  readonly quantity: string;
  readonly reduce_only: boolean;
  /** 该意图占用的计划风险额（十进制字符串；调用方按 #37 尺寸结果传入）。 */
  readonly reserved_risk: string;
  /** 触发收盘时间（RFC3339 UTC）；用于 §6 的 30 秒提交窗口。 */
  readonly trigger_close_at: string | null;
}

/** 提交一个意图的入参。 */
export interface OrderIntentSubmitInput {
  readonly scope: TradeScope;
  readonly client_intent_id: string;
  /** 关联请求标识（REQ-G-05）。 */
  readonly request_id: string;
  readonly source: 'sandbox_sim' | 'strategy_a' | 'strategy_b';
  readonly strategy_version: string | null;
  readonly plan: IntentOrderPlan;
  /** 当前时刻（RFC3339 UTC）。 */
  readonly now: string;
  /** 客户端订单标识；缺省时由意图标识派生。 */
  readonly client_order_id?: string;
}

/** 自动策略来源：策略 A 与策略 B 在授权、缺准入即拒上同权。 */
function isAutoStrategySource(source: string): boolean {
  return source === 'strategy_a' || source === 'strategy_b';
}

/** 提交一个意图的结果。 */
export interface OrderIntentSubmitOutcome {
  /** `created`：本次新建意图；`duplicate`：命中既有意图。 */
  readonly outcome: 'created' | 'duplicate';
  readonly intent: OrderIntentReport;
  readonly reason_code: OrderIntentReasonCode | null;
  /** 重复请求且计划与既有意图不一致（仍然不新建订单）。 */
  readonly plan_conflict: boolean;
  /** 本次是否调用提交端口。拒绝、超时或抛错也记为已调用。 */
  readonly port_called: boolean;
}

type IntentAdmissionRejection = {
  readonly reason_code: OrderIntentReasonCode;
  readonly detail: string;
};

type PreparedIntentSubmission =
  | { readonly kind: 'finished'; readonly result: OrderIntentSubmitOutcome }
  | { readonly kind: 'prepared'; readonly dispatch: () => OrderIntentSubmitOutcome };

// ================================================== 对账 / 回报

/** 回报入参（延迟回报、重复回报都走这里）。 */
export interface OrderIntentReportInput {
  readonly client_intent_id: string;
  /** 回报唯一标识（去重键）。 */
  readonly report_id: string;
  readonly request_id: string;
  /** 回报声称的订单状态。 */
  readonly order_state: string;
  /** 回报声称的已成交数量。 */
  readonly filled_quantity: string;
  /** 回报发生时刻（RFC3339 UTC）。 */
  readonly occurred_at: string;
}

export type IntentReportKind =
  | 'applied'
  | 'awaiting_evidence'
  | 'duplicate_report'
  | 'ignored_state_regression'
  | 'ignored_unknown_order_state';

export interface OrderIntentReportOutcome {
  readonly kind: IntentReportKind;
  readonly intent: OrderIntentReport;
  /** 意图状态是否真的变了。 */
  readonly changed: boolean;
  readonly reason_code: OrderIntentReasonCode | null;
}

export type IntentReconcileKind = 'reconciled' | 'unresolved' | 'already_resolved';

export interface OrderIntentReconcileOutcome {
  readonly kind: IntentReconcileKind;
  readonly intent: OrderIntentReport;
  /** 查单看到的订单状态（没有订单则为 null）。 */
  readonly order_state: string | null;
  /** 订单声称的已成交数量。 */
  readonly order_filled_quantity: string;
  /** 成交表里已记录的成交数量合计。 */
  readonly recorded_quantity: string;
  /** 是否重新提交过——**恒为 false**（本模块没有重发入口）。 */
  readonly resubmitted: boolean;
}

/** 重启后识别一个意图的结果。 */
export interface OrderIntentResumeReport {
  readonly intent: OrderIntentReport;
  /** 已确认的订单状态（无订单为 null）。 */
  readonly order_state: string | null;
  /** 成交表里已记录的成交数量合计。 */
  readonly recorded_quantity: string;
  /** 是否已有可确认的结果（成交已对账）。 */
  readonly confirmed: boolean;
  /** 是否还需要继续对账（状态不明）。 */
  readonly needs_reconcile: boolean;
}

// ================================================== 内部工具

function parseSubmitAck(value: unknown): VerifiedSubmitAck | undefined {
  if (value === null || typeof value !== 'object' ||
      !('order_state' in value) || typeof value.order_state !== 'string' || !isKnownOrderState(value.order_state) ||
      !('filled_quantity' in value) || typeof value.filled_quantity !== 'string' ||
      !('exchange_order_id' in value) || (value.exchange_order_id !== null && typeof value.exchange_order_id !== 'string')) {
    return undefined;
  }
  try {
    Decimal.parse(value.filled_quantity);
  } catch {
    return undefined;
  }
  return {
    order_state: value.order_state,
    filled_quantity: value.filled_quantity,
    exchange_order_id: value.exchange_order_id,
  };
}

function parsePayload(raw: string): OrderIntentPayload {
  const parsed = JSON.parse(raw) as Partial<OrderIntentPayload>;
  const submitAck = parseSubmitAck(parsed.submit_ack);
  return {
    source: parsed.source ?? 'unknown',
    strategy_version: parsed.strategy_version ?? null,
    request_id: parsed.request_id ?? '',
    client_order_id: parsed.client_order_id ?? '',
    instId: parsed.instId ?? '',
    side: parsed.side ?? '',
    order_type: parsed.order_type ?? '',
    limit_price: parsed.limit_price ?? null,
    quantity: parsed.quantity ?? '0.00000000',
    reduce_only: parsed.reduce_only === true,
    reserved_risk: parsed.reserved_risk ?? '0.00000000',
    trigger_close_at: parsed.trigger_close_at ?? null,
    deadline_at: parsed.deadline_at ?? null,
    applied_reports: parsed.applied_reports ?? [],
    history: parsed.history ?? [],
    reconciled_order: parsed.reconciled_order,
    ...(submitAck === undefined ? {} : { submit_ack: submitAck }),
  };
}

function serializePayload(payload: OrderIntentPayload): string {
  return JSON.stringify(payload);
}

function appendHistory(
  history: readonly OrderIntentHistoryEntry[],
  entry: OrderIntentHistoryEntry,
): OrderIntentHistoryEntry[] {
  return [...history, entry];
}

/** 契约 §6 的 30 秒提交窗口。 */
export const INTENT_SUBMIT_WINDOW_SECONDS = 30;

/**
 * 校验时间入参是 RFC3339 UTC 时间。
 *
 * 时间由调用方显式传入（本模块不读时钟）。若放任非法时间进入，
 * `Date.parse` 会得到 `NaN`，`now >= deadline` 恒为 false —— 那样
 * **契约 §6 的 30 秒提交窗口会被无声跳过**，所以这里直接拒绝。
 */
export function assertTimestamp(value: string, field: string): void {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new TradeError('trade_invalid_argument', `${field} 必须是 RFC3339 UTC 时间`, {
      field,
      value_length: typeof value === 'string' ? value.length : 0,
    });
  }
}

/** 触发收盘 + 30 秒 = 提交截止时刻。 */
export function intentDeadline(triggerCloseAt: string): string {
  assertTimestamp(triggerCloseAt, 'trigger_close_at');
  const parsed = Date.parse(triggerCloseAt);
  return new Date(parsed + INTENT_SUBMIT_WINDOW_SECONDS * 1000)
    .toISOString()
    .replace(/\.000Z$/, 'Z');
}

/** 已终结（不再需要推进）的意图状态。 */
export function isResolvedState(state: OrderIntentState): boolean {
  return (
    state === 'filled' ||
    state === 'reconciled_filled' ||
    state === 'reconciled_partial' ||
    state === 'reconciled_canceled' ||
    state === 'canceled' ||
    state === 'expired' ||
    state === 'risk_rejected' ||
    state === 'position_managed'
  );
}

const KNOWN_ORDER_STATES: readonly string[] = [
  'new',
  'open',
  'partially_filled',
  'filled',
  'canceled',
  'rejected',
];

export function isKnownOrderState(orderState: string): boolean {
  return KNOWN_ORDER_STATES.includes(orderState);
}

/**
 * 把订单状态映射成意图状态。
 *
 * - 意图已经在 `unknown` → 映射到 `reconciled_*`（对账结论）；
 * - 意图已经在 `reconciled_*` → 保持同族（迟到的回报不推翻已对账结论）；
 * - 其余 → 契约 §6 的常规映射。
 */
export function mapOrderStateToIntent(
  current: OrderIntentState,
  orderState: string,
): OrderIntentState {
  switch (current) {
    case 'unknown':
      if (orderState === 'filled') {
        return 'reconciled_filled';
      }
      if (orderState === 'partially_filled') {
        return 'reconciled_partial';
      }
      if (orderState === 'canceled' || orderState === 'rejected') {
        return 'reconciled_canceled';
      }
      return 'unknown';
    case 'reconciled_filled':
      return 'reconciled_filled';
    case 'reconciled_partial':
      return 'reconciled_partial';
    case 'reconciled_canceled':
      return 'reconciled_canceled';
    case 'filled':
      return 'filled';
    case 'position_managed':
      return 'position_managed';
    default:
      break;
  }
  switch (orderState) {
    case 'new':
      return 'submitted';
    case 'open':
      return 'acknowledged';
    case 'partially_filled':
      return 'partially_filled';
    case 'filled':
      return 'filled';
    case 'canceled':
    case 'rejected':
      return 'canceled';
    default:
      return current;
  }
}

/** 同一 `client_intent_id` 的计划是否一致（用于如实报出冲突，不新建意图）。 */
function samePlan(intent: OrderIntentReport, plan: IntentOrderPlan): boolean {
  return (
    intent.instId === plan.instId &&
    intent.side === plan.side &&
    intent.order_type === plan.order_type &&
    intent.quantity === plan.quantity &&
    intent.reserved_risk === plan.reserved_risk
  );
}

// ================================================== 管理器

export interface OrderIntentManagerOptions {
  /** 提交端口；缺省时只能查单 / 查成交 / 读意图，不能新建意图。 */
  readonly submit?: IntentSubmitPort;
}

/**
 * 订单意图管理器：幂等提交、超时对账、回报去重、重启识别。
 *
 * **本模块没有任何「重新提交」入口**：超时后的唯一出路是
 * `reconcile`（查单 / 查成交）与 `applyReport`（回报）。
 */
export class OrderIntentManager {
  readonly store: OrderIntentStore;
  private readonly submitPort: IntentSubmitPort | null;

  constructor(store: OrderIntentStore, options: OrderIntentManagerOptions = {}) {
    this.store = store;
    this.submitPort = options.submit ?? null;
  }

  get scope(): TradeScope {
    return this.store.scope;
  }

  // ------------------------------------------------------------ 读意图

  /** 读一个意图的读模型。 */
  get(clientIntentId: string): OrderIntentReport | undefined {
    const row = this.store.find(clientIntentId);
    return row === undefined ? undefined : this.toReport(row);
  }

  /** 列出作用域内的意图读模型。 */
  list(state?: OrderIntentState): OrderIntentReport[] {
    return this.store.list(state).map(row => this.toReport(row));
  }

  /**
   * 重启后识别一个意图及其已确认结果。
   *
   * 回答三件事：意图在不在、已确认到什么程度、还要不要继续对账。
   */
  resume(clientIntentId: string): OrderIntentResumeReport {
    const row = this.store.find(clientIntentId);
    if (row === undefined) {
      throw new TradeError('trade_entity_not_found', '意图不存在', {
        client_intent_id_length: clientIntentId.length,
      });
    }
    const intent = this.toReport(row);
    const candidate = this.store.findOrderByClientOrderId(intent.client_order_id);
    const order = candidate?.intent_id === clientIntentId ? candidate : undefined;
    const recorded = order === undefined ? Decimal.ZERO : this.recordedQuantity(order);
    const evidence = parsePayload(row.payload).reconciled_order;
    const confirmed = evidence?.terminal === true && order !== undefined &&
      this.reconciledOrder(order).terminal && this.orderEvidenceMatches(order, recorded) &&
      Decimal.parse(evidence.quantity).equals(Decimal.parse(order.quantity)) &&
      Decimal.parse(evidence.filled_quantity).equals(recorded);
    return {
      intent,
      order_state: order?.state ?? null,
      recorded_quantity: recorded.toString(),
      confirmed,
      needs_reconcile: !confirmed && (!isResolvedState(intent.state) || evidence !== undefined),
    };
  }

  // ------------------------------------------------------------ 幂等提交

  /**
   * 提交一个意图（幂等）。
   *
   * - 意图**已存在** → 返回既有意图，`reason_code='duplicate_intent'`，
   *   **不调用提交端口、不新建订单、不重复记账**。
   * - 意图**不存在** → 建行（`draft → awaiting_submit`）→ 调提交端口 →
   *   按受理结果推进状态。
   * - 提交**超时** → 意图停在 `unknown`（占用保留），等待查单 / 查成交或回报。
   */
  submit(input: OrderIntentSubmitInput): OrderIntentSubmitOutcome {
    const prepared = this.prepareSubmission(input);
    return prepared.kind === 'finished' ? prepared.result : prepared.dispatch();
  }

  /** 事务装配入口。调用方提交写事务后，才可调用本次返回的一次性 dispatch。 */
  prepareSubmission(
    input: OrderIntentSubmitInput,
    admission?: () => IntentAdmissionRejection | null,
  ): PreparedIntentSubmission {
    const scope = input.scope;
    this.store.assertScope(scope);
    assertClientIntentId(scope, input.client_intent_id);
    assertTimestamp(input.now, 'now');
    if (input.source !== 'sandbox_sim' && !isAutoStrategySource(input.source)) {
      throw new TradeError('trade_invalid_argument', '意图来源无效');
    }
    if (this.submitPort === null) {
      throw new TradeError('trade_invalid_argument', '未配置提交端口，不能新建意图', {});
    }

    const existing = this.store.find(input.client_intent_id);
    if (existing !== undefined) {
      const intent = this.toReport(existing);
      return { kind: 'finished', result: {
        outcome: 'duplicate',
        intent,
        reason_code: 'duplicate_intent',
        /** 同一标识但计划不同：仍然返回既有意图，只把冲突如实报出来。 */
        plan_conflict: !samePlan(intent, input.plan),
        /** 重复请求**没有**调用提交端口。 */
        port_called: false,
      } };
    }

    const clientOrderId = input.client_order_id ?? makeClientOrderId(input.client_intent_id);
    const boundOrder = this.store.findOrderByClientOrderId(clientOrderId);
    if (boundOrder !== undefined && boundOrder.intent_id !== input.client_intent_id) {
      throw new TradeError('trade_duplicate_id', '客户端订单标识已绑定到另一个意图', {
        client_order_id_length: clientOrderId.length,
      });
    }

    const now = input.now;
    const deadlineAt =
      input.plan.trigger_close_at === null ? null : intentDeadline(input.plan.trigger_close_at);

    const authorization = isAutoStrategySource(input.source)
      ? this.store.authorization.checkRiskIncrease(input.plan.instId, input.plan.side, input.plan.reduce_only)
      : null;
    if (authorization) {
      this.store.authorization.recordRejection(authorization, input.source, input.request_id, input.client_intent_id, now);
    }

    const payload: OrderIntentPayload = {
      source: input.source,
      strategy_version: input.strategy_version,
      request_id: input.request_id,
      client_order_id: clientOrderId,
      instId: input.plan.instId,
      side: input.plan.side,
      order_type: input.plan.order_type,
      limit_price: input.plan.limit_price,
      quantity: input.plan.quantity,
      reduce_only: input.plan.reduce_only,
      reserved_risk: input.plan.reserved_risk,
      trigger_close_at: input.plan.trigger_close_at,
      deadline_at: deadlineAt,
      applied_reports: [],
      history: [],
    };

    const created = this.store.insert({
      mode: scope.mode,
      account_id: scope.account_id,
      client_intent_id: input.client_intent_id,
      state: 'draft',
      payload: serializePayload(payload),
      created_at: now,
      updated_at: now,
    });
    if (!created) {
      // 并发下另一条路径已建行：按重复请求处理，不新建订单。
      const intent = this.requireReport(input.client_intent_id);
      return { kind: 'finished', result: {
        outcome: 'duplicate',
        intent,
        reason_code: 'duplicate_intent',
        plan_conflict: !samePlan(intent, input.plan),
        port_called: false,
      } };
    }

    // 契约 §6：触发收盘到提交必须 < 30 秒，超时即 expired，不补单。
    if (deadlineAt !== null && Date.parse(now) >= Date.parse(deadlineAt)) {
      this.advance(input.client_intent_id, 'awaiting_submit', now, null, '意图已建立，准备提交');
      this.advance(
        input.client_intent_id,
        'expired',
        now,
        'intent_expired',
        '触发收盘到提交已超过 30 秒，按契约作废，不补单',
      );
      return { kind: 'finished', result: {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'intent_expired',
        plan_conflict: false,
        port_called: false,
      } };
    }

    const riskAdmission = authorization ? null : isAutoStrategySource(input.source) && !input.plan.reduce_only && admission === undefined
      ? { reason_code: 'risk_trading_disarmed', detail: '自动新增风险缺少账户风险准入' } satisfies IntentAdmissionRejection
      : admission?.();
    const rejection = authorization ?? riskAdmission;
    if (rejection) {
      return { kind: 'finished', result: {
        outcome: 'created',
        intent: this.reject(input.client_intent_id, rejection.reason_code, now, rejection.detail),
        reason_code: rejection.reason_code,
        plan_conflict: false,
        port_called: false,
      } };
    }

    this.advance(input.client_intent_id, 'awaiting_submit', now, null, '意图已建立，准备提交');
    this.advance(input.client_intent_id, 'submitted', now, null, '已记录提交尝试，等待受理回报');
    const port = this.submitPort;
    let dispatched = false;
    return {
      kind: 'prepared',
      dispatch: () => {
        if (dispatched) {
          throw new TradeError('trade_duplicate_id', '提交尝试已被消费', {});
        }
        dispatched = true;
        return this.dispatchSubmission(port, input, clientOrderId);
      },
    };
  }

  private dispatchSubmission(
    port: IntentSubmitPort,
    input: OrderIntentSubmitInput,
    clientOrderId: string,
  ): OrderIntentSubmitOutcome {
    const { scope, now } = input;
    let ack: IntentSubmitAck;
    try {
      ack = port.submit({
        scope,
        client_intent_id: input.client_intent_id,
        client_order_id: clientOrderId,
        plan: input.plan,
        now,
      });
    } catch (error) {
      // 「本模式不可执行」是确定性的前置失败（不可能有订单在途），终结后保留稳定错误码并标记终结结果。
      if (isTradeError(error) && error.code === 'trade_mode_not_executable') {
        try {
          this.advance(
            input.client_intent_id,
            'canceled',
            now,
            null,
            '模式不可执行，确定性前置失败，无订单在途',
          );
        } catch {
          let intentState: string | undefined;
          try {
            intentState = this.store.find(input.client_intent_id)?.state;
          } catch {
            intentState = undefined;
          }
          throw new TradeError(error.code, error.message, {
            ...error.detail,
            termination_recorded: false,
            ...(intentState === undefined ? {} : { intent_state: intentState }),
          });
        }
        throw new TradeError(error.code, error.message, {
          ...error.detail,
          termination_recorded: true,
        });
      }
      // 其余异常（撮合进程崩溃、通道异常…）一律按「提交结果未知」处理：
      // 意图停在 `unknown`、占用保留，等查单 / 查成交对账。**绝不重发。**
      this.advance(
        input.client_intent_id,
        'unknown',
        now,
        'unknown_state_reconcile_required',
        '提交过程异常，订单状态未知，等待查单查成交对账',
      );
      return {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'unknown_state_reconcile_required',
        plan_conflict: false,
        port_called: true,
      };
    }

    if (ack.status === 'timeout') {
      this.advance(
        input.client_intent_id,
        'unknown',
        now,
        'unknown_state_reconcile_required',
        '提交回报超时，等待查单查成交对账',
      );
      return {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'unknown_state_reconcile_required',
        plan_conflict: false,
        port_called: true,
      };
    }

    if (ack.status === 'rejected') {
      // 终结只做**一次**写库：历史按 §6 迁移路径逐条追加 `cancel_pending` 与 `canceled`，
      // 状态一次落到 `canceled`。写失败时意图保持原状态并抛错，不留 `cancel_pending` 悬挂。
      this.advance(
        input.client_intent_id,
        'canceled',
        now,
        'exchange_rejected',
        '提交被拒，意图结束，未产生订单',
      );
      return {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'exchange_rejected',
        plan_conflict: false,
        port_called: true,
      };
    }

    let ackFilledQuantity: Decimal;
    try {
      ackFilledQuantity = Decimal.parse(ack.filled_quantity);
    } catch {
      this.advance(input.client_intent_id, 'unknown', now, 'unknown_state_reconcile_required', '受理回报缺少一致的订单与成交证据');
      return {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'unknown_state_reconcile_required',
        plan_conflict: false,
        port_called: true,
      };
    }

    const order = this.store.findOrderByClientOrderId(clientOrderId);
    if (order?.intent_id !== input.client_intent_id || order.state !== ack.order_state ||
        !this.orderEvidenceMatches(order, this.recordedQuantity(order)) ||
        !Decimal.parse(order.filled_quantity).equals(ackFilledQuantity)) {
      this.advance(input.client_intent_id, 'unknown', now, 'unknown_state_reconcile_required', '受理回报缺少一致的订单与成交证据');
      return {
        outcome: 'created',
        intent: this.requireReport(input.client_intent_id),
        reason_code: 'unknown_state_reconcile_required',
        plan_conflict: false,
        port_called: true,
      };
    }
    const target = mapOrderStateToIntent('submitted', order.state);
    if (target === 'partially_filled') {
      this.advance(input.client_intent_id, 'acknowledged', now, null, '落库订单及成交确认已受理');
    }
    this.advance(input.client_intent_id, target, now, null, '提交回报核对通过', {
      submit_ack: {
        order_state: ack.order_state,
        filled_quantity: ack.filled_quantity,
        exchange_order_id: order.exchange_order_id,
      },
      ...(target === 'submitted' ? {} : { reconciled_order: this.reconciledOrder(order) }),
    });
    return {
      outcome: 'created',
      intent: this.requireReport(input.client_intent_id),
      reason_code: null,
      plan_conflict: false,
      port_called: true,
    };
  }

  /** 风险 / 权限拒绝：`draft → risk_rejected`（不提交、不产生订单）。 */
  reject(
    clientIntentId: string,
    reasonCode: OrderIntentReasonCode,
    now: string,
    note: string,
  ): OrderIntentReport {
    this.advance(clientIntentId, 'risk_rejected', now, reasonCode, note);
    return this.requireReport(clientIntentId);
  }

  // ------------------------------------------------------------ 超时对账

  /**
   * 超时对账：**只查单 / 查成交**，再推进意图状态。
   *
   * - 查不到订单 → 状态仍不明，意图停在 `unknown`，**占用保留**；
   * - 订单已终结 → 推进到对应的 `reconciled_*`；
   * - 订单还在途（`new` / `open`）→ 仍不明，占用保留。
   *
   * 本方法**不调用提交端口**：超时订单一律不补发（契约 §6、产品方案 §5）。
   */
  reconcile(clientIntentId: string, now: string): OrderIntentReconcileOutcome {
    assertTimestamp(now, 'now');
    const row = this.store.find(clientIntentId);
    if (row === undefined) {
      throw new TradeError('trade_entity_not_found', '意图不存在', {
        client_intent_id_length: clientIntentId.length,
      });
    }
    let intent = this.toReport(row);
    const previous = parsePayload(row.payload).reconciled_order;
    if (isResolvedState(intent.state) || previous?.terminal) {
      const order = this.store.findOrderByIntent(clientIntentId);
      return {
        kind: 'already_resolved',
        intent,
        order_state: order?.state ?? null,
        order_filled_quantity: order === undefined ? '0.00000000' : order.filled_quantity,
        recorded_quantity: order === undefined ? '0.00000000' : this.recordedQuantity(order).toString(),
        resubmitted: false,
      };
    }

    // 查单。
    const candidate = this.store.findOrderByClientOrderId(intent.client_order_id);
    const order = candidate?.intent_id === clientIntentId ? candidate : undefined;
    if (intent.state === 'submitted' || (intent.state === 'awaiting_submit' && order !== undefined)) {
      this.advance(clientIntentId, 'unknown', now, 'unknown_state_reconcile_required', '提交回报尚未确认');
      intent = this.requireReport(clientIntentId);
    }
    if (order === undefined) {
      // 查单查成交都没有 → 状态不明。**不重发**，占用保留。
      this.note(clientIntentId, now, '查单与查成交都没有结果，状态仍不明，保留占用');
      return {
        kind: 'unresolved',
        intent: this.requireReport(clientIntentId),
        order_state: null,
        order_filled_quantity: '0.00000000',
        recorded_quantity: '0.00000000',
        resubmitted: false,
      };
    }

    // 查成交。
    const recorded = this.recordedQuantity(order);
    const orderFilled = Decimal.parse(order.filled_quantity);
    let target: OrderIntentState | null = null;
    if (this.orderEvidenceMatches(order, recorded)) {
      if (order.state === 'filled' || order.state === 'partially_filled') {
        target = order.state;
      } else if (order.state === 'canceled' || order.state === 'rejected') {
        target = recorded.isPositive() ? 'partially_filled' : 'canceled';
      }
    }

    if (target === null) {
      this.note(
        clientIntentId,
        now,
        '订单仍在途或成交证据不一致，保留尚未移交的占用',
      );
      return {
        kind: 'unresolved',
        intent: this.requireReport(clientIntentId),
        order_state: order.state,
        order_filled_quantity: orderFilled.toString(),
        recorded_quantity: recorded.toString(),
        resubmitted: false,
      };
    }

    const evidence = this.reconciledOrder(order);
    if (previous && (!Decimal.parse(previous.quantity).equals(Decimal.parse(evidence.quantity)) ||
        Decimal.parse(previous.filled_quantity).compare(recorded) > 0)) {
      return {
        kind: 'unresolved', intent, order_state: order.state,
        order_filled_quantity: orderFilled.toString(), recorded_quantity: recorded.toString(), resubmitted: false,
      };
    }
    const mapped = intent.state === 'unknown' && !evidence.terminal
      ? 'unknown'
      : mapOrderStateToIntent(intent.state, target);
    const reasonCode = order.state === 'rejected' ? 'exchange_rejected' : null;
    const details = { reconciled_order: evidence };
    if (mapped === intent.state || findIntentTransitionPath(intent.state, mapped) === null) {
      this.note(clientIntentId, now, '已对清订单与成交，更新剩余占用', details);
    } else {
      this.advance(
        clientIntentId,
        mapped,
        now,
        reasonCode,
        '查单查成交对账完成',
        details,
      );
    }
    const intentAfter = this.requireReport(clientIntentId);
    return {
      kind: evidence.terminal ? 'reconciled' : 'unresolved',
      intent: intentAfter,
      order_state: order.state,
      order_filled_quantity: orderFilled.toString(),
      recorded_quantity: recorded.toString(),
      resubmitted: false,
    };
  }

  // ------------------------------------------------------------ 回报处理

  /**
   * 处理一条回报（延迟回报、重复回报都走这里）。
   *
   * - **重复回报**（同一 `report_id` 已处理过）→ 不改状态、不重复记账；
   * - **延迟回报** → 推进状态；状态已经更靠后时**不倒退**；
   * - 回报只推进**意图状态**，不写订单 / 成交 / 账本（那是执行器的职责），
   *   因此重复回报在结构上就不可能二次记账。
   */
  applyReport(input: OrderIntentReportInput): OrderIntentReportOutcome {
    assertTimestamp(input.occurred_at, 'occurred_at');
    const row = this.store.find(input.client_intent_id);
    if (row === undefined) {
      throw new TradeError('trade_entity_not_found', '意图不存在', {
        client_intent_id_length: input.client_intent_id.length,
      });
    }
    const intent = this.toReport(row);
    const payload = parsePayload(row.payload);

    if (payload.applied_reports.includes(input.report_id)) {
      return {
        kind: 'duplicate_report',
        intent,
        changed: false,
        reason_code: null,
      };
    }

    const appliedReports = [...payload.applied_reports, input.report_id];

    const persist = (
      nextState: OrderIntentState,
      nextPayload: OrderIntentPayload,
      at: string,
    ): void => {
      this.store.update({
        mode: row.mode,
        account_id: row.account_id,
        client_intent_id: row.client_intent_id,
        state: nextState,
        payload: serializePayload(nextPayload),
        created_at: row.created_at,
        updated_at: at,
      });
    };

    if (!isKnownOrderState(input.order_state)) {
      const nextPayload: OrderIntentPayload = {
        ...payload,
        applied_reports: appliedReports,
        history: appendHistory(payload.history, {
          state: intent.state,
          at: input.occurred_at,
          reason_code: null,
          note: '回报声称的订单状态不可识别，状态未推进',
        }),
      };
      persist(intent.state, nextPayload, input.occurred_at);
      return {
        kind: 'ignored_unknown_order_state',
        intent: this.requireReport(input.client_intent_id),
        changed: false,
        reason_code: null,
      };
    }

    const target = payload.reconciled_order?.terminal
      ? intent.state
      : mapOrderStateToIntent(intent.state, input.order_state);

    const partialProgress = intent.state === 'partially_filled' && input.order_state === 'partially_filled';
    if ((target !== intent.state || partialProgress) && !isResolvedState(intent.state) && !payload.reconciled_order?.terminal) {
      const order = this.store.findOrderByClientOrderId(intent.client_order_id);
      if (order?.intent_id !== input.client_intent_id ||
          !this.orderEvidenceMatches(order, this.recordedQuantity(order)) ||
          order.state !== input.order_state ||
          !Decimal.parse(order.filled_quantity).equals(Decimal.parse(input.filled_quantity))) {
        this.note(input.client_intent_id, input.occurred_at, '订单回报缺少一致的落库成交证据，保留占用');
        return {
          kind: 'awaiting_evidence',
          intent: this.requireReport(input.client_intent_id),
          changed: false,
          reason_code: intent.reason_code,
        };
      }
      if (intent.state === 'unknown' || intent.state === 'partially_filled') {
        this.reconcile(input.client_intent_id, input.occurred_at);
        const current = this.store.find(input.client_intent_id);
        if (current !== undefined) {
          this.store.update({
            ...current,
            payload: serializePayload({ ...parsePayload(current.payload), applied_reports: appliedReports }),
          });
        }
        const updated = this.requireReport(input.client_intent_id);
        return {
          kind: 'applied',
          intent: updated,
          changed: updated.state !== intent.state,
          reason_code: updated.reason_code,
        };
      }
    }

    if (target === intent.state) {
      const nextPayload: OrderIntentPayload = {
        ...payload,
        applied_reports: appliedReports,
        history: appendHistory(payload.history, {
          state: intent.state,
          at: input.occurred_at,
          reason_code: null,
          note: '回报与当前状态一致，状态未变',
        }),
      };
      persist(intent.state, nextPayload, input.occurred_at);
      return {
        kind: 'applied',
        intent: this.requireReport(input.client_intent_id),
        changed: false,
        reason_code: null,
      };
    }

    const path = findIntentTransitionPath(intent.state, target);
    if (path === null) {
      const nextPayload: OrderIntentPayload = {
        ...payload,
        applied_reports: appliedReports,
        history: appendHistory(payload.history, {
          state: intent.state,
          at: input.occurred_at,
          reason_code: null,
          note: '回报会让意图状态倒退，已忽略',
        }),
      };
      persist(intent.state, nextPayload, input.occurred_at);
      return {
        kind: 'ignored_state_regression',
        intent: this.requireReport(input.client_intent_id),
        changed: false,
        reason_code: null,
      };
    }

    const reasonCode = input.order_state === 'rejected' ? 'exchange_rejected' : null;
    const order = this.store.findOrderByClientOrderId(intent.client_order_id);
    this.advance(input.client_intent_id, target, input.occurred_at, reasonCode, '已对清订单回报与成交', {
      applied_reports: appliedReports,
      reconciled_order: order && this.reconciledOrder(order),
    });
    return {
      kind: 'applied',
      intent: this.requireReport(input.client_intent_id),
      changed: true,
      reason_code: reasonCode,
    };
  }

  // ------------------------------------------------------------ 内部

  private requireReport(clientIntentId: string): OrderIntentReport {
    const report = this.get(clientIntentId);
    if (report === undefined) {
      throw new TradeError('trade_entity_not_found', '意图不存在', {
        client_intent_id_length: clientIntentId.length,
      });
    }
    return report;
  }

  /** 推进意图状态（按 §6 的迁移图，必要时走中间态）。 */
  private advance(
    clientIntentId: string,
    target: OrderIntentState,
    at: string,
    reasonCode: OrderIntentReasonCode | null,
    note: string | null,
    payloadPatch?: Partial<OrderIntentPayload>,
  ): void {
    const row = this.store.find(clientIntentId);
    if (row === undefined) {
      throw new TradeError('trade_entity_not_found', '意图不存在', {
        client_intent_id_length: clientIntentId.length,
      });
    }
    const payload = parsePayload(row.payload);
    const current = isOrderIntentState(row.state) ? row.state : 'draft';
    if (current === target) {
      this.note(clientIntentId, at, note === null ? '状态未变' : note, payloadPatch);
      return;
    }
    const path = findIntentTransitionPath(current, target);
    if (path === null) {
      throw new TradeError('trade_invalid_argument', '订单意图状态迁移不在契约 §6 的合法图内', {
        from: current,
        to: target,
      });
    }
    let state = current;
    let history = payload.history;
    for (const step of path.slice(1)) {
      history = appendHistory(history, {
        state: step,
        at,
        reason_code: reasonCode,
        note,
      });
      state = step;
    }
    const nextPayload: OrderIntentPayload = { ...payload, ...payloadPatch, history };
    this.store.update({
      mode: row.mode,
      account_id: row.account_id,
      client_intent_id: row.client_intent_id,
      state,
      payload: serializePayload(nextPayload),
      created_at: row.created_at,
      updated_at: at,
    });
  }

  /** 只追加一条历史，不改状态。 */
  private note(
    clientIntentId: string,
    at: string,
    note: string,
    payloadPatch?: Partial<OrderIntentPayload>,
  ): void {
    const row = this.store.find(clientIntentId);
    if (row === undefined) {
      return;
    }
    const payload = parsePayload(row.payload);
    const nextPayload: OrderIntentPayload = {
      ...payload,
      ...payloadPatch,
      history: appendHistory(payload.history, {
        state: row.state,
        at,
        reason_code: null,
        note,
      }),
    };
    this.store.update({
      mode: row.mode,
      account_id: row.account_id,
      client_intent_id: row.client_intent_id,
      state: row.state,
      payload: serializePayload(nextPayload),
      created_at: row.created_at,
      updated_at: at,
    });
  }

  private recordedQuantity(order: OrderRow): Decimal {
    let total = Decimal.ZERO;
    const seen = new Set<string>();
    for (const fill of this.store.listFillsByOrder(order.client_order_id)) {
      if (seen.has(fill.fill_id)) {
        continue;
      }
      seen.add(fill.fill_id);
      total = total.add(Decimal.parse(fill.quantity));
    }
    return total;
  }

  private reconciledOrder(order: OrderRow): ReconciledOrder {
    return {
      quantity: order.quantity,
      filled_quantity: order.filled_quantity,
      terminal: order.state === 'filled' || order.state === 'canceled' || order.state === 'rejected',
    };
  }

  private orderEvidenceMatches(order: OrderRow | undefined, recorded: Decimal): boolean {
    if (order === undefined || !recorded.equals(Decimal.parse(order.filled_quantity))) {
      return false;
    }
    const quantity = Decimal.parse(order.quantity);
    if (!quantity.isPositive() || recorded.isNegative() || recorded.compare(quantity) > 0) {
      return false;
    }
    switch (order.state) {
      case 'filled': return recorded.equals(quantity);
      case 'partially_filled': return recorded.isPositive() && recorded.compare(quantity) < 0;
      case 'canceled': return recorded.compare(quantity) < 0;
      case 'rejected':
      case 'new':
      case 'open': return recorded.isZero();
      default: return false;
    }
  }

  private toReport(row: OrderIntentRow): OrderIntentReport {
    const payload = parsePayload(row.payload);
    const state = isOrderIntentState(row.state) ? row.state : 'draft';
    const occupancy = intentOccupancy(state, payload.reserved_risk, payload.reconciled_order);
    const lastReason = [...payload.history]
      .reverse()
      .find(entry => entry.reason_code !== null)?.reason_code ?? null;
    return {
      client_intent_id: row.client_intent_id,
      mode: row.mode,
      account_id: row.account_id,
      state,
      reason_code: (state !== 'unknown' && lastReason === 'unknown_state_reconcile_required'
        ? null
        : lastReason) as OrderIntentReasonCode | null,
      source: payload.source,
      strategy_version: payload.strategy_version,
      request_id: payload.request_id,
      client_order_id: payload.client_order_id,
      instId: payload.instId,
      side: payload.side,
      order_type: payload.order_type,
      quantity: payload.quantity,
      reserved_risk: payload.reserved_risk,
      occupied_risk: occupancy.occupied_risk,
      occupancy_retained: occupancy.retained,
      exposure_handover: occupancy.handover,
      trigger_close_at: payload.trigger_close_at,
      deadline_at: payload.deadline_at,
      applied_report_count: payload.applied_reports.length,
      history: payload.history,
      ...(payload.submit_ack === undefined ? {} : { submit_ack: payload.submit_ack }),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }
}

/**
 * 绑定命名空间的意图管理器入口（主进程 / IPC 层**只调这个**）。
 *
 * 为什么要一个工厂：契约 §12 的 `trade:intent-submit` 由主进程处理，
 * 主进程不该自己拼 `client_intent_id`，也不该分别构造存储与管理器。
 * 这里一次给出：
 *
 * - 生成标识：`makeClientIntentId(scope, ulid)`（纯函数，ULID 由主进程生成）；
 * - 提交 / 查单对账 / 回报：`submit` / `reconcile` / `applyReport`；
 * - 查询状态与已确认结果：`resume(clientIntentId)`（含 `confirmed`、`needs_reconcile`）。
 *
 * **不新增任何 IPC 通道**：通道集合仍按契约 §12 冻结为
 * `trade:intent-submit` / `trade:intent-cancel`，本工厂只提供领域入口。
 */
export function createOrderIntentManager(
  db: TradeSqlPort,
  scope: TradeScope,
  submit?: IntentSubmitPort,
): OrderIntentManager {
  return new OrderIntentManager(new OrderIntentStore(db, scope), { submit });
}
