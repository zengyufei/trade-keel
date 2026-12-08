/**
 * 同币互斥与 A setup 优先级（REQ-T2-13，#44）。
 *
 * 口径来源：`docs/architecture/t2-execution-contract.md` §11「同根冲突与互斥」与
 * `交易策略与产品方案.md` §3.1.1「互斥与优先级」、§3.1.4 验收用例。
 * **本模块不改写契约**，只把 §11 的规则落成可执行的判定：
 *
 * 1. **占用键**是 `(mode, account_id, base_ccy)`（契约 §8：策略持仓按基础币互斥，
 *    `base_ccy` 由 instId 推导，现货与永续同基础币合计）。一个基础币上同时最多
 *    一笔 A 入场意图或一笔 A 持仓：不叠仓、不对冲、不并发透支。
 * 2. **已有持仓 / 未对清入场意图优先**；被占用的币上，别的 setup 只展示不进场。
 * 3. **setup 优先级**复用 #43 的 `resolveSameCoinPriority`（v0.1 已成交 → v0.2 只展示；
 *    v0.2 已确认突破并等待回踩/1h 确认 → 优先于 v0.1，v0.1 待触发状态作废）。
 * 4. **同刻同级多产品竞争**：同级做多优先已授权现货；败选只展示，**不换产品重试**。
 *
 * 分层说明（与契约 §9.2 / §9.3 一致）：
 *
 * - `reason` 是**决策级依据串**（与 #43 的 `V02PriorityResolution.reason` 同一层），
 *   不是 §9.2 领域码，不写 `reason_code`；
 * - `domain_code` 只在契约 §9.2 已有对应码时才出现
 *   （`duplicate_intent` / `product_unauthorized` / `short_not_supported`），
 *   **本模块不新增领域码**；
 * - `rule_trace` 是过程留痕（契约 §9.3），不是领域码、不是拒绝原因。
 *
 * 边界：本模块是纯 TypeScript 领域判定，不 import Electron / Node API，
 * 通过本地 SQLite 端口访问台账，不发任何交易所请求（契约 §1、§3）。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import { assertScope, scopeLabel, type TradeScope } from './modes';
import { TradeRepository, type TradeSqlPort, type TradeTransactionalPort } from './repository';
import { SandboxExecutor, type SandboxExecutionInput, type SandboxExecutionResult } from './sandbox-executor';
import type { ReplayOutput } from './strategy-a-v01';
import {
  resolveSameCoinPriority,
  type V02PriorityResolution,
  type V02ReplayOutput,
  type V02V01State,
} from './strategy-a-v02';

/** 产品种类：现货与永续合计进同一个基础币占用键。 */
export type SameCoinProduct = 'spot' | 'perp';

/** A 的两个 setup（契约 §10.2 / §10.3）。 */
export type SameCoinSetup = 'v0.1' | 'v0.2';

/**
 * setup 在某一刻的状态。
 *
 * - `absent`：没有 setup（不存在、已到期结束、已关闭）；
 * - `pending_trigger`：v0.1 已形成 setup、等 5m 穿越触发；
 * - `waiting_pullback`：v0.2 已确认突破、等回踩 / 1h 确认；
 * - `triggered`：已触发，可以提交入场；
 * - `filled`：已成交（持仓或已对清入场）；
 * - `ended`：v0.2 的 setup 已结束（到期 / 失效 / 取消）。
 */
export type SameCoinSetupState =
  | 'absent'
  | 'pending_trigger'
  | 'waiting_pullback'
  | 'triggered'
  | 'filled'
  | 'ended';

/**
 * 决策级依据串。
 *
 * **不是**契约 §9.2 的领域码（不写 `reason_code`）；它是「为什么这样判」的稳定短码，
 * 与 #43 的 `V02PriorityResolution.reason` 同一层。
 */
export type SameCoinDecisionReason =
  /** 已有策略 A 持仓占用该基础币。 */
  | 'occupied_by_position'
  /** 已有未对清的策略 A 入场意图占用该基础币。 */
  | 'occupied_by_intent'
  /** 已有沙盘手动模拟仓占用该基础币（不是 A 持仓，但同样不开新 A 仓）。 */
  | 'occupied_by_manual_position'
  /** 已有外部 / OKX App 侧仓位占用该基础币。 */
  | 'occupied_by_external_position'
  | 'occupied_by_manual_order'
  | 'occupied_by_external_order'
  /** 已有归属未知的持仓占用该基础币（按占用处理，先核对归属）。 */
  | 'occupied_by_unknown_attribution'
  /** v0.1 已成交：保留管理，别的 setup 只展示。 */
  | 'v01_already_filled'
  /** v0.2 已成交：保留管理，别的 setup 只展示。 */
  | 'v02_already_filled'
  /** v0.1 待触发状态持有自动位。 */
  | 'v01_pending_holds_slot'
  /** v0.2 已确认突破并进入等待 / 1h 确认，优先于 v0.1。 */
  | 'v02_confirmed_breakout_priority'
  /** v0.1 的旧 setup 已被作废，必须等新的 1h 回撤。 */
  | 'v01_requires_new_1h_pullback'
  /** 同级做多竞争：已授权现货优先。 */
  | 'spot_preferred_same_tier'
  /** 现货不能做空（契约 §9.2 权限/范围组）。 */
  | 'short_not_supported'
  /** 产品未授权。 */
  | 'product_not_authorized'
  /** 该 setup 未启用自动开仓。 */
  | 'setup_disabled'
  /** 该 setup 已结束（到期 / 失效 / 取消）。 */
  | 'setup_ended'
  /** 同一产品下重复候选，只保留一个。 */
  | 'same_product_duplicate'
  /** 没有可用的 setup。 */
  | 'no_active_setup';

/** 契约 §9.2 已有领域码；本模块只引用既有码，不新增。 */
export type SameCoinDomainCode =
  | 'duplicate_intent'
  | 'product_unauthorized'
  | 'short_not_supported';

// ------------------------------------------------------------------ 基础币推导

/**
 * 从 instId 推导基础币（契约 §8「`base_ccy` 由 instId 推导」）。
 *
 * - `BTC-USDT` → `BTC`（现货）
 * - `BTC-USDT-SWAP` → `BTC`（永续）
 * - `BTC-USDT-250627` → `BTC`（交割合约）
 *
 * 现货与永续同基础币共用一个占用键，这就是「同币互斥覆盖现货/永续竞争」的依据。
 */
export function deriveBaseCcy(instId: string): string {
  if (typeof instId !== 'string') {
    throw new TradeError('trade_invalid_argument', 'instId 必须是字符串', { field: 'instId' });
  }
  const base = (instId.split('-')[0] ?? '').trim().toUpperCase();
  if (base === '') {
    throw new TradeError('trade_invalid_argument', 'instId 缺少基础币段', {
      inst_id_length: instId.length,
    });
  }
  return base;
}

/** 从本票支持的 instId 推导产品，交割及其他产品不参与自动竞争。 */
export function deriveProduct(instId: string): SameCoinProduct {
  if (typeof instId !== 'string') {
    throw new TradeError('trade_invalid_argument', 'instId 必须是字符串', { field: 'instId' });
  }
  const parts = instId.split('-');
  if (parts[0]?.trim() && parts[1]?.trim()) {
    if (parts.length === 2) return 'spot';
    if (parts.length === 3 && parts[2] === 'SWAP') return 'perp';
  }
  throw new TradeError('trade_invalid_argument', 'instId 必须是现货或永续标识', {
    inst_id_length: instId.length,
  });
}

// ------------------------------------------------------------------ 占用快照

/**
 * 持仓 / 意图的来源归属。
 *
 * **`ownership='strategy'` 不等于「A 持仓」**：沙盘手动模拟单也经
 * `SandboxExecutor` 落库，库内 `ownership` 同样是 `strategy`（契约 §12.1 已冻结
 * 「不能只靠库内 `ownership` 二值猜测」）。因此归属必须由策略台账 / 意图来源
 * （`order_intents.payload` 的策略版本，或主进程注入的登记表）判定。
 *
 * - `strategy_a`：策略 A（v0.1 / v0.2）的意图或持仓；
 * - `manual`：沙盘手动模拟单；
 * - `external`：外部 / OKX App 侧登记仓位；
 * - `unknown`：无法归属（**按占用处理**，宁可少开仓，不可多开仓）。
 */
export type SameCoinAttribution = 'strategy_a' | 'manual' | 'external' | 'unknown';

/**
 * 归属解析端口：由主进程注入（#30 的手动台账 / 策略台账登记表）。
 *
 * 未注入时使用库内证据：
 * 外部仓按 `ownership='external'` 识别；意图按 payload 里的策略版本标记识别；
 * 其余一律 `unknown`（按占用处理，不放行新仓）。
 */
export interface SameCoinAttributionPort {
  attributePosition(input: {
    readonly scope: TradeScope;
    readonly position_id: string;
    readonly inst_id: string;
    readonly ownership: string;
  }): SameCoinPositionSource;
  attributeIntent(input: {
    readonly scope: TradeScope;
    readonly client_intent_id: string;
    readonly inst_id: string | null;
    readonly payload: string;
  }): SameCoinAttribution;
}

export type SameCoinPositionSource =
  | { readonly attribution: 'strategy_a'; readonly setup: SameCoinSetup }
  | { readonly attribution: Exclude<SameCoinAttribution, 'strategy_a'>; readonly setup: null };

const UNKNOWN_POSITION_SOURCE: SameCoinPositionSource = { attribution: 'unknown', setup: null };

function parsePayload(payload: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { ...parsed };
    }
    return {};
  } catch {
    return {};
  }
}

function payloadAttribution(payload: Record<string, unknown>): SameCoinAttribution {
  if (payload.source === 'manual_sandbox' || payload.source === 'manual') return 'manual';
  if (payload.source === 'external') return 'external';
  if (payload.strategy_version === 'A-v0.1' || payload.strategy_version === 'A-v0.2') return 'strategy_a';
  return 'unknown';
}

/** 占用该基础币的 A（策略归属）持仓。 */
export type SameCoinOccupiedPosition = SameCoinPositionSource & {
  readonly position_id: string;
  readonly inst_id: string;
  readonly base_ccy: string;
  readonly product: SameCoinProduct | null;
  readonly direction: 'long' | 'short';
  readonly state: string;
  readonly quantity: string;
};

/** 占用该基础币的未对清 A 入场意图。 */
export interface SameCoinOccupiedIntent {
  readonly client_intent_id: string;
  /** 归属到的 instId；无法归属时为 `null`（未知归属按占用处理）。 */
  readonly inst_id: string | null;
  readonly base_ccy: string | null;
  readonly product: SameCoinProduct | null;
  readonly state: string;
  readonly side: 'buy' | 'sell' | null;
  /** 该意图是否已有已确认成交。 */
  readonly has_confirmed_fill: boolean;
  readonly attribution: SameCoinAttribution;
}

/** 同一 `(mode, account_id, base_ccy)` 的占用快照。 */
export interface SameCoinOccupancy {
  readonly scope: TradeScope;
  readonly base_ccy: string;
  readonly positions: readonly SameCoinOccupiedPosition[];
  readonly intents: readonly SameCoinOccupiedIntent[];
  /** 该基础币上是否已被占用（持仓或未对清入场意图）。 */
  readonly occupied: boolean;
  /** 该基础币上是否有策略 A 自身的持仓或未对清入场意图。 */
  readonly a_occupied: boolean;
  /** 占用者里出现的非 A 归属（手动 / 外部 / 未知），去重。 */
  readonly non_a_attributions: readonly Exclude<SameCoinAttribution, 'strategy_a'>[];
}

/**
 * 意图已走到终态：不再占用自动位。
 *
 * 取自契约 §6 的意图状态机终态与 §9.2 的两类到期：
 * `risk_rejected` / `canceled` / `expired` / `reconciled_canceled` 表示**不会**再入场；
 * `filled` / `position_managed` / `reconciled_filled` / `reconciled_partial` 表示**已经**入场，
 * 由持仓占用键承担（避免同一笔既算意图又算持仓）。
 */
const SETTLED_INTENT_STATES: ReadonlySet<string> = new Set([
  'risk_rejected',
  'canceled',
  'expired',
  'reconciled_canceled',
  'filled',
  'position_managed',
  'reconciled_filled',
  'reconciled_partial',
]);

interface IntentRow {
  readonly client_intent_id: string;
  readonly state: string;
  readonly payload: string;
}

interface IntentOrderRow {
  readonly client_order_id: string;
  readonly intent_id: string;
  readonly instId: string;
  readonly side: string;
  readonly state: string;
}

interface OpenPositionRow {
  readonly position_id: string;
  readonly instId: string;
  readonly base_ccy: string;
  readonly ownership: string;
  readonly direction: string;
  readonly state: string;
  readonly quantity: string;
  readonly opened_at: string;
}

const TERMINAL_ORDER_STATES = new Set(['filled', 'canceled', 'rejected']);

function productOfStoredInstrument(instId: string | null): SameCoinProduct | null {
  if (instId === null) return null;
  const parts = instId.split('-');
  if (!parts[0]?.trim() || !parts[1]?.trim()) return null;
  if (parts.length === 2) return 'spot';
  return parts.length === 3 && parts[2] === 'SWAP' ? 'perp' : null;
}

/**
 * 读取某作用域下某基础币的占用快照。
 *
 * 只读、只按 `(mode, account_id)` 过滤（契约 §3「跨模式 / 跨账户读写一律拒绝」）：
 * - 持仓：**全部归属**、未平、数量为正；现货与永续一起按 `base_ccy` 归并。
 *   不能只查 `ownership='strategy'`——沙盘手动模拟单落库也是 `strategy`
 *   （契约 §12.1），只按 `ownership` 会把手动仓误当 A 持仓；
 * - 意图：回报未知或委托还有未对清的风险（契约 §6）。只以明确的只减仓标记排除退出委托。
 *
 * 归属解析顺序：注入的 `attributionPort`（主进程台账）优先；未注入时退回
 * 库内意图来源和增仓成交证据。无法归属一律记
 * `unknown` 并按占用处理。
 */
export function readSameCoinOccupancy(
  port: TradeSqlPort,
  scope: TradeScope,
  baseCcy: string,
  attributionPort?: SameCoinAttributionPort,
): SameCoinOccupancy {
  const base = baseCcy.trim().toUpperCase();
  const scopeParams = [scope.mode, scope.account_id];

  const openPositions = port.all<OpenPositionRow>(
    `SELECT position_id, instId, base_ccy, ownership, direction, state, quantity, opened_at
       FROM positions
      WHERE mode = ? AND account_id = ?
      ORDER BY position_id ASC`,
    scopeParams,
  );

  const livePositions = openPositions.filter(
    row => row.state !== 'closed' && Decimal.parse(row.quantity).isPositive(),
  );
  const intentRows = port.all<IntentRow>(
    `SELECT client_intent_id, state, payload
       FROM order_intents
      WHERE mode = ? AND account_id = ?
      ORDER BY rowid ASC`,
    scopeParams,
  );
  const orderRows = port.all<IntentOrderRow>(
    `SELECT client_order_id, intent_id, instId, side, state
       FROM orders
      WHERE mode = ? AND account_id = ?
      ORDER BY rowid ASC`,
    scopeParams,
  );
  const fills = port.all<{ client_order_id: string; filled_at: string }>(
    `SELECT client_order_id, filled_at FROM fills WHERE mode = ? AND account_id = ?`,
    scopeParams,
  );
  const filledOrderIds = new Set(fills.map(fill => fill.client_order_id));
  const orderById = new Map(orderRows.map(order => [order.client_order_id, order]));
  const intentById = new Map(intentRows.map(intent => [intent.client_intent_id, intent]));
  const intentAttribution = (intent: IntentRow, instId: string | null) =>
    attributionPort?.attributeIntent({
      scope,
      client_intent_id: intent.client_intent_id,
      inst_id: instId,
      payload: intent.payload,
    }) ?? payloadAttribution(parsePayload(intent.payload));

  function attributedFromFills(row: OpenPositionRow): SameCoinPositionSource {
    const openingTime = Date.parse(row.opened_at);
    const side = row.direction === 'short' ? 'sell' : 'buy';
    const sources = new Set<SameCoinAttribution>();
    const versions = new Set<unknown>();
    let hasOpeningFill = false;
    for (const fill of fills) {
      const order = orderById.get(fill.client_order_id);
      const fillTime = Date.parse(fill.filled_at);
      if (order?.instId !== row.instId || order.side !== side || !(fillTime >= openingTime)) continue;
      const intent = intentById.get(order.intent_id);
      const details = intent === undefined ? {} : parsePayload(intent.payload);
      if (details.reduce_only === true) continue;
      if (fillTime === openingTime) hasOpeningFill = true;
      sources.add(intent === undefined ? 'unknown' : intentAttribution(intent, row.instId));
      versions.add(details.strategy_version);
    }
    if (!hasOpeningFill || sources.size !== 1) return UNKNOWN_POSITION_SOURCE;
    if (sources.has('manual')) return { attribution: 'manual', setup: null };
    if (sources.has('external')) return { attribution: 'external', setup: null };
    if (sources.has('strategy_a') && versions.size === 1) {
      if (versions.has('A-v0.1')) return { attribution: 'strategy_a', setup: 'v0.1' };
      if (versions.has('A-v0.2')) return { attribution: 'strategy_a', setup: 'v0.2' };
    }
    return UNKNOWN_POSITION_SOURCE;
  }

  const positions: SameCoinOccupiedPosition[] = livePositions
    .filter(row => row.base_ccy.trim().toUpperCase() === base)
    .map(row => ({
      position_id: row.position_id,
      inst_id: row.instId,
      base_ccy: row.base_ccy,
      product: productOfStoredInstrument(row.instId),
      direction: row.direction === 'short' ? 'short' : 'long',
      state: row.state,
      quantity: row.quantity,
      ...(row.ownership === 'external' ? { attribution: 'external', setup: null } satisfies SameCoinPositionSource :
        attributionPort?.attributePosition({
          scope,
          position_id: row.position_id,
          inst_id: row.instId,
          ownership: row.ownership,
        }) ?? attributedFromFills(row)),
    }));

  const ordersByIntent = new Map<string, IntentOrderRow[]>();
  for (const order of orderRows) {
    const bucket = ordersByIntent.get(order.intent_id);
    if (bucket === undefined) {
      ordersByIntent.set(order.intent_id, [order]);
    } else {
      bucket.push(order);
    }
  }

  const intents: SameCoinOccupiedIntent[] = [];
  for (const intent of intentRows) {
    const orders = ordersByIntent.get(intent.client_intent_id) ?? [];
    const payload = parsePayload(intent.payload);
    if (payload.reduce_only === true) continue;
    const pendingOrders = orders.filter(order => !TERMINAL_ORDER_STATES.has(order.state));
    const orderOnCoin = pendingOrders.find(order => deriveBaseCcy(order.instId) === base);
    if (pendingOrders.length > 0 && orderOnCoin === undefined) continue;
    const allMatched = orders.length > 0 && orders.every(order =>
      order.state === 'filled' && filledOrderIds.has(order.client_order_id),
    );
    if (pendingOrders.length === 0 && (SETTLED_INTENT_STATES.has(intent.state) ||
      (intent.state === 'awaiting_submit' && allMatched))) continue;
    const instId = orderOnCoin?.instId ?? orders[0]?.instId ??
      (typeof payload.instId === 'string' && payload.instId.trim() !== '' ? payload.instId : null);
    const side = orderOnCoin?.side ?? orders[0]?.side ?? payload.side;
    const attributed = instId === null ? null : deriveBaseCcy(instId);
    if (attributed !== null && attributed !== base) {
      continue;
    }
    intents.push({
      client_intent_id: intent.client_intent_id,
      inst_id: instId,
      base_ccy: attributed,
      product: productOfStoredInstrument(instId),
      state: intent.state,
      side: side === 'buy' || side === 'sell' ? side : null,
      has_confirmed_fill: orders.some(order => filledOrderIds.has(order.client_order_id)),
      attribution: intentAttribution(intent, instId),
    });
  }

  const nonAAttributions: Array<Exclude<SameCoinAttribution, 'strategy_a'>> = [];
  for (const item of [...positions, ...intents]) {
    if (item.attribution !== 'strategy_a' && !nonAAttributions.includes(item.attribution)) {
      nonAAttributions.push(item.attribution);
    }
  }

  return {
    scope,
    base_ccy: base,
    positions,
    intents,
    occupied: positions.length > 0 || intents.length > 0,
    a_occupied:
      positions.some(item => item.attribution === 'strategy_a') ||
      intents.some(item => item.attribution === 'strategy_a'),
    non_a_attributions: nonAAttributions,
  };
}

// ------------------------------------------------------------------ 候选与决策

/** 同一时刻争同一个自动位的候选。 */
export interface SameCoinCandidate {
  readonly setup: SameCoinSetup;
  readonly product: SameCoinProduct;
  readonly inst_id: string;
  readonly base_ccy: string;
  readonly direction: 'long' | 'short';
  /** 该 setup 是否已启用自动开仓（产 §3.1：两个 setup 可分别关掉自动开仓）。 */
  readonly setup_enabled: boolean;
  /** 该产品是否已授权（现货 / 永续分别授权）。 */
  readonly product_authorized: boolean;
  /** setup 标识：v0.1 用 t0 收盘时刻，v0.2 用锚点键；用来区分「同一个 setup」。 */
  readonly setup_id: string;
  readonly state: SameCoinSetupState;
}

/** 已有持仓 / 意图占用时的占用者。 */
export interface SameCoinOccupant {
  readonly kind: 'position' | 'intent';
  readonly id: string;
  /** 归属：`strategy_a` 才是「已有 A 持仓 / A 意图」。 */
  readonly attribution: SameCoinAttribution;
  readonly setup: SameCoinSetup | null;
  readonly inst_id: string | null;
  readonly product: SameCoinProduct | null;
  readonly direction: 'long' | 'short' | null;
  readonly state: string;
}

/** 单个候选的判定结果。 */
export interface SameCoinCandidateOutcome {
  readonly setup: SameCoinSetup;
  readonly product: SameCoinProduct;
  readonly inst_id: string;
  readonly base_ccy: string;
  readonly direction: 'long' | 'short';
  /** 该候选此刻是否可以新建一笔 A 入场意图。 */
  readonly may_open_entry: boolean;
  /** 胜出 / 被拒依据。 */
  readonly reason: SameCoinDecisionReason;
  /** 人可读依据（不含凭证、账户明文、绝对路径）。 */
  readonly detail: string;
  /** §9.2 领域码；本模块不新增领域码，无对应码时为 `null`。 */
  readonly domain_code: SameCoinDomainCode | null;
  /** 契约 §11：败选只展示，不换产品重试。 */
  readonly retry_other_product_allowed: false;
  /** 候选角色。 */
  readonly role: 'entry_allowed' | 'slot_holder' | 'managing' | 'rejected';
}

/** 跨时刻保持的槽位快照：记住被 v0.2 作废的 v0.1 setup。 */
export interface SameCoinSlotSnapshot {
  readonly scope: TradeScope;
  readonly base_ccy: string;
  /** 已被 v0.2 作废的 v0.1 setup 标识；`null` 表示当前没有作废记录。 */
  readonly voided_v01_setup_id: string | null;
  readonly voided_v01_setup_ids: readonly string[];
}

/** 新建一个空快照。 */
export function emptySameCoinSlotSnapshot(
  scope: TradeScope,
  baseCcy: string,
): SameCoinSlotSnapshot {
  return { scope, base_ccy: baseCcy.trim().toUpperCase(), voided_v01_setup_id: null, voided_v01_setup_ids: [] };
}

export interface SameCoinDecisionInput {
  readonly scope: TradeScope;
  readonly base_ccy: string;
  readonly occupancy: SameCoinOccupancy;
  readonly candidates: readonly SameCoinCandidate[];
  readonly snapshot: SameCoinSlotSnapshot;
  /** v0.2 本轮是否已确认过突破（区分「v0.2 结束后」与「从未突破」）。 */
  readonly v02_had_confirmed_breakout: boolean;
}

/** 同一基础币、同一时刻的互斥与优先级判定结果。 */
export interface SameCoinDecision {
  readonly scope: TradeScope;
  readonly base_ccy: string;
  /** 已有持仓 / 意图占用者（已有优先）。 */
  readonly occupant: SameCoinOccupant | null;
  /** 持有自动位的候选（无占用时）。 */
  readonly slot_holder: SameCoinCandidate | null;
  /** 已有仓位仍在管理的 setup（v0.1 已成交 → 保留管理）。 */
  readonly manage_setup: SameCoinSetup | null;
  /** 此刻是否允许新建一笔 A 入场意图。 */
  readonly entry_allowed: boolean;
  /** 胜出 / 占用的决策依据。 */
  readonly reason: SameCoinDecisionReason;
  /** setup 层优先级判定（复用 #43 的 `resolveSameCoinPriority`）。 */
  readonly setup_priority: V02PriorityResolution;
  /** 每个候选的判定结果。 */
  readonly outcomes: readonly SameCoinCandidateOutcome[];
  /** 当前 v0.1 待触发 setup 是否已被作废。 */
  readonly v01_pending_invalidated: boolean;
  /** 当前 v0.1 待触发 setup 是否必须等新的 1h 回撤。 */
  readonly v01_requires_new_1h_pullback: boolean;
  /** 更新后的槽位快照（跨时刻传递）。 */
  readonly snapshot: SameCoinSlotSnapshot;
  /** 过程留痕（契约 §9.3：不是领域码、不是拒绝原因）。 */
  readonly rule_trace: readonly string[];
}

function candidateOrder(left: SameCoinCandidate, right: SameCoinCandidate): number {
  if (left.setup !== right.setup) {
    return left.setup === 'v0.1' ? -1 : 1;
  }
  if (left.product !== right.product) {
    return left.product === 'spot' ? -1 : 1;
  }
  return left.inst_id < right.inst_id ? -1 : left.inst_id > right.inst_id ? 1 : 0;
}

/** 非 A 归属占用的拒绝依据：必须能指出来源，不能写成「已有 A 持仓」。 */
function nonAOccupancyReason(attribution: SameCoinAttribution, kind: SameCoinOccupant['kind']): SameCoinDecisionReason {
  if (attribution === 'manual') {
      return kind === 'position' ? 'occupied_by_manual_position' : 'occupied_by_manual_order';
  }
  if (attribution === 'external') {
      return kind === 'position' ? 'occupied_by_external_position' : 'occupied_by_external_order';
  }
  return 'occupied_by_unknown_attribution';
}

function nonAAttributionLabel(attribution: SameCoinAttribution): string {
  if (attribution === 'manual') {
    return '沙盘手动模拟';
  }
  if (attribution === 'external') {
    return '外部';
  }
  return '归属未知的';
}

/**
 * 同币互斥与优先级判定。
 *
 * 判定顺序固定（对应契约 §11「相同收盘时刻：先纳入所有到期必需高周期 K 线 → 判失效 →
 * 处理优先级 → 最后判触发」）：
 *
 * 1. **占用优先**：已有 A 持仓 / 未对清入场意图 → 全部候选只展示；
 * 2. **setup 优先级**：复用 #43 的 `resolveSameCoinPriority`；
 * 3. **产品竞争**：同级做多优先已授权现货；败选不换产品重试。
 */
export function decideSameCoinSlot(input: SameCoinDecisionInput): SameCoinDecision {
  const base = input.base_ccy.trim().toUpperCase();
  assertScope(input.occupancy.scope, input.scope);
  assertScope(input.snapshot.scope, input.scope);
  if (input.occupancy.base_ccy !== base || input.snapshot.base_ccy !== base) {
    throw new TradeError('trade_invalid_argument', '占用与快照必须属于同一个基础币');
  }
  const trace: string[] = [];
  trace.push(`same_coin:${scopeLabel(input.scope)}:${base}`);

  for (const candidate of input.candidates) {
    if (candidate.base_ccy.trim().toUpperCase() !== base || deriveBaseCcy(candidate.inst_id) !== base ||
      deriveProduct(candidate.inst_id) !== candidate.product) {
      throw new TradeError('trade_invalid_argument', '候选的基础币与判定的基础币不一致', {
        field: 'candidates.base_ccy',
      });
    }
  }

  const candidates = [...input.candidates].sort(candidateOrder);

  const occupiedPosition = input.occupancy.positions[0] ?? null;
  const occupiedAIntent =
    input.occupancy.intents.find(item => item.attribution === 'strategy_a') ?? null;
  const occupiedNonAIntent =
    input.occupancy.intents.find(item => item.attribution !== 'strategy_a') ?? null;
  const aPosition = input.occupancy.positions.find(item => item.attribution === 'strategy_a') ?? null;
  const positionConflict = aPosition !== null &&
    !checkSameCoinExitAttribution(input.occupancy, aPosition.position_id, aPosition.setup).allowed;
  const filledCandidate = aPosition === null ? null : candidates.find(candidate =>
    !positionConflict && candidate.state === 'filled' && candidate.setup === aPosition.setup && candidate.inst_id === aPosition.inst_id &&
    candidate.direction === aPosition.direction,
  ) ?? null;

  const v01Candidates = candidates.filter(candidate => candidate.setup === 'v0.1');
  const v02Candidates = candidates.filter(candidate => candidate.setup === 'v0.2');
  const activeV01 = v01Candidates.filter(candidate => candidate.setup_enabled);
  const activeV02 = v02Candidates.filter(candidate => candidate.setup_enabled);

  const v01State: V02V01State = aPosition?.setup === 'v0.1'
    ? 'filled'
    : activeV01.some(
          candidate =>
            candidate.state === 'pending_trigger' || candidate.state === 'triggered',
        )
      ? 'pending_trigger'
      : 'absent';
  const v02State = activeV02.some(candidate => candidate.state === 'triggered')
    ? 'triggered'
    : activeV02.some(candidate => candidate.state === 'waiting_pullback')
      ? 'waiting_pullback'
      : activeV02.some(candidate => candidate.state === 'ended')
        ? 'ended'
        : 'no_setup';

  // 未启用自动开仓的 v0.2 不能抢自动位，也不能作废 v0.1 的待触发状态
  // （产 §3.1.1「已启用自动开仓的 v0.2」）。
  const effectiveBreakout = activeV02.length > 0 && input.v02_had_confirmed_breakout;

  // setup 优先级直接复用 #43 的判定，不另算一套。
  const setupPriority = resolveSameCoinPriority({
    v02_state: input.occupancy.occupied ? 'no_setup' : v02State,
    v01_state: input.occupancy.occupied && v01State !== 'filled' ? 'absent' : v01State,
    v02_had_confirmed_breakout: !input.occupancy.occupied && effectiveBreakout,
  });

  // v0.1 待触发状态的作废记录（契约 §11「v0.1 待触发状态作废，需等新 1h 回撤」）。
  //
  // 作废只约束**被作废的那一个 setup**：新的 1h 回撤会形成新的 setup 标识，
  // 不受旧作废记录约束（这正是「等新回撤」的含义）。
  const pendingV01 = activeV01.filter(candidate =>
    candidate.state === 'pending_trigger' || candidate.state === 'triggered',
  );
  let voidedV01SetupId = input.snapshot.voided_v01_setup_id;
  const voidedV01SetupIds = new Set(input.snapshot.voided_v01_setup_ids);
  if (voidedV01SetupId !== null) voidedV01SetupIds.add(voidedV01SetupId);
  if (!input.occupancy.occupied && setupPriority.invalidate_v01_pending && setupPriority.v02_action === 'take_slot') {
    for (const candidate of pendingV01) {
      if (voidedV01SetupIds.has(candidate.setup_id)) continue;
      voidedV01SetupId = candidate.setup_id;
      voidedV01SetupIds.add(candidate.setup_id);
      trace.push(`priority:v01_pending_invalidated:${candidate.setup_id}`);
    }
  }
  const v01RequiresNewPullback = pendingV01.some(candidate => voidedV01SetupIds.has(candidate.setup_id));

  // 持有自动位的 setup：v0.2 拿到位时是 v0.2；v0.2 结束后由仍然有效的 v0.1 接管。
  const slotOwner: SameCoinSetup | 'none' =
    setupPriority.v02_action === 'take_slot'
      ? 'v0.2'
      : setupPriority.v02_action === 'display_only'
        ? 'v0.1'
        : pendingV01.some(candidate => !voidedV01SetupIds.has(candidate.setup_id))
          ? 'v0.1'
          : 'none';
  const slotReason: SameCoinDecisionReason =
    slotOwner === 'v0.2'
      ? 'v02_confirmed_breakout_priority'
      : slotOwner === 'v0.1'
        ? 'v01_pending_holds_slot'
        : 'no_active_setup';

  // 同级产品竞争：先按方向裁掉不能做的产品，再按「做多优先已授权现货」选胜者。
  const eligible = candidates.filter(
    candidate =>
      candidate.setup === slotOwner &&
      candidate.setup_enabled &&
      candidate.product_authorized &&
      candidate.state !== 'absent' &&
      candidate.state !== 'ended' &&
      candidate.state !== 'filled' &&
      !(
        candidate.setup === 'v0.1' &&
        voidedV01SetupIds.has(candidate.setup_id)
      ),
  );
  const directional = eligible.filter(
    candidate => candidate.direction === 'long' || candidate.product === 'perp',
  );
  const productWinner = pickProductWinner(directional);

  const outcomes: SameCoinCandidateOutcome[] = [];
  let occupant: SameCoinOccupant | null = null;
  let manageSetup: SameCoinSetup | null = null;
  let entryAllowed = false;
  let decisionReason: SameCoinDecisionReason = slotReason;

  // 已有占用优先：A 自身占用排最前；手动 / 外部 / 未知归属同样阻塞，
  // 但理由必须指出来源，不能混写成「已有 A 持仓」（契约 §12.1、产 §3.1.1）。
  const nonAPosition = occupiedPosition;

  if (aPosition !== null) {
    occupant = {
      kind: 'position',
      id: aPosition.position_id,
      attribution: 'strategy_a',
      setup: positionConflict ? null : aPosition.setup,
      inst_id: aPosition.inst_id,
      product: aPosition.product,
      direction: aPosition.direction,
      state: aPosition.state,
    };
    decisionReason = 'occupied_by_position';
    trace.push(positionConflict ? 'occupied:position_attribution_conflict' : 'occupied:strategy_position');
  } else if (nonAPosition !== null) {
    occupant = {
      kind: 'position',
      id: nonAPosition.position_id,
      attribution: nonAPosition.attribution,
      setup: null,
      inst_id: nonAPosition.inst_id,
      product: nonAPosition.product,
      direction: nonAPosition.direction,
      state: nonAPosition.state,
    };
    decisionReason = nonAOccupancyReason(nonAPosition.attribution, 'position');
    trace.push(`occupied:${nonAPosition.attribution}:position`);
  } else if (occupiedAIntent !== null) {
    occupant = {
      kind: 'intent',
      id: occupiedAIntent.client_intent_id,
      attribution: 'strategy_a',
      setup: null,
      inst_id: occupiedAIntent.inst_id,
      product: occupiedAIntent.product,
      direction: null,
      state: occupiedAIntent.state,
    };
    decisionReason = 'occupied_by_intent';
    trace.push('occupied:strategy_intent');
  } else if (occupiedNonAIntent !== null) {
    occupant = {
      kind: 'intent',
      id: occupiedNonAIntent.client_intent_id,
      attribution: occupiedNonAIntent.attribution,
      setup: null,
      inst_id: occupiedNonAIntent.inst_id,
      product: occupiedNonAIntent.product,
      direction: null,
      state: occupiedNonAIntent.state,
    };
    decisionReason = nonAOccupancyReason(occupiedNonAIntent.attribution, 'intent');
    trace.push(`occupied:${occupiedNonAIntent.attribution}:intent`);
  }

  if (occupant !== null) {
    manageSetup = occupant.setup;
  }

  for (const candidate of candidates) {
    const outcome = evaluateCandidate(candidate, {
      occupant,
      slotOwner,
      productWinner,
      slotReason,
      voidedV01SetupIds,
      filledCandidate,
    });
    outcomes.push(outcome);
    if (outcome.role === 'entry_allowed') {
      entryAllowed = true;
    }
  }

  if (filledCandidate?.setup === 'v0.1') {
    // v0.1 已成交：保留管理；v0.2 只展示不进场（契约 §11）。
    decisionReason = 'v01_already_filled';
  }
  if (filledCandidate?.setup === 'v0.2') decisionReason = 'v02_already_filled';

  return {
    scope: input.scope,
    base_ccy: base,
    occupant,
    // 已被持仓 / 意图占用时，自动位由占用者持有，不再给候选。
    slot_holder: occupant !== null ? null : productWinner,
    manage_setup: manageSetup,
    entry_allowed: entryAllowed,
    reason: decisionReason,
    setup_priority: setupPriority,
    outcomes,
    // 作废记录一旦写下就保留，作为「这个 setup 曾被 v0.2 作废」的历史；
    // 当前 v0.1 待触发 setup 是否正是被作废的那一个，由
    // `v01_requires_new_1h_pullback` 表达。
    v01_pending_invalidated: voidedV01SetupId !== null,
    v01_requires_new_1h_pullback: v01RequiresNewPullback,
    snapshot: {
      scope: input.scope,
      base_ccy: base,
      voided_v01_setup_id: voidedV01SetupId,
      voided_v01_setup_ids: [...voidedV01SetupIds],
    },
    rule_trace: trace,
  };
}

/** 策略退出调用前核验同标的归属，拒绝时由上层保留保护并提示人工处理。 */
export function checkSameCoinExitAttribution(
  occupancy: SameCoinOccupancy,
  positionId: string,
  setup: SameCoinSetup,
): { readonly allowed: true } | { readonly allowed: false; readonly detail: string } {
  const position = occupancy.positions.find(row => row.position_id === positionId);
  if (position?.attribution === 'strategy_a' && position.setup === setup &&
    !occupancy.positions.some(row => row.position_id !== positionId && row.inst_id === position.inst_id) &&
    !occupancy.intents.some(row => row.attribution !== 'strategy_a' &&
      (row.inst_id === null || row.inst_id === position.inst_id))) {
    return { allowed: true };
  }
  return { allowed: false, detail: '无法确认退出只会减少对应策略的仓位，保留保护并提示人工核对' };
}

/**
 * 同级产品竞争：做多优先已授权现货；空头只剩永续。
 *
 * 败选只展示、不换产品重试（契约 §11），因此这里只挑一个胜者，
 * 其它候选一律判负。
 */
function pickProductWinner(eligible: readonly SameCoinCandidate[]): SameCoinCandidate | null {
  if (eligible.length === 0) {
    return null;
  }
  const spot = eligible.find(candidate => candidate.product === 'spot');
  if (spot !== undefined) {
    return spot;
  }
  const perp = eligible.find(candidate => candidate.product === 'perp');
  if (perp !== undefined) {
    return perp;
  }
  return null;
}

export interface SameCoinEntryInput extends Omit<SameCoinDecisionInput, 'occupancy'> {
  readonly attribution?: SameCoinAttributionPort;
  /** 仅为本时刻胜出的候选组装报价、尺寸和模拟委托。 */
  readonly execution: SandboxExecutionInput;
  /** 在同一写事务内检查账户最新余额/风险并预留，拒绝时不得写入。 */
  readonly reserve: (repository: TradeRepository, candidate: SameCoinCandidate) => boolean;
}

export type SameCoinEntryResult =
  | { readonly kind: 'blocked'; readonly decision: SameCoinDecision }
  | { readonly kind: 'duplicate'; readonly decision: SameCoinDecision; readonly reason: 'duplicate_intent' }
  | { readonly kind: 'budget_rejected'; readonly decision: SameCoinDecision }
  | { readonly kind: 'executed'; readonly decision: SameCoinDecision; readonly result: SandboxExecutionResult };

/** 一次沙盘自动入场。持锁重读占用，串行预留，再用既有执行器撮合。 */
export function executeSameCoinEntry(db: TradeTransactionalPort, input: SameCoinEntryInput): SameCoinEntryResult {
  const { scope, execution } = input;
  assertScope(execution.scope, scope);
  if (scope.mode !== 'sandbox') {
    throw new TradeError('trade_mode_not_executable', '本阶段只允许 sandbox 模式执行', { mode: scope.mode });
  }
  return db.writeTransaction(() => {
    const occupancy = readSameCoinOccupancy(db, scope, input.base_ccy, input.attribution);
    const decision = decideSameCoinSlot({ ...input, occupancy });
    const winner = decision.slot_holder;
    if (!decision.entry_allowed || winner === null) return { kind: 'blocked', decision };

    const { request, instrument } = execution;
    if (request.instId !== winner.inst_id || instrument.instId !== winner.inst_id ||
        instrument.base_ccy.toUpperCase() !== decision.base_ccy || request.reduce_only === true ||
        request.side !== (winner.direction === 'long' ? 'buy' : 'sell') ||
        execution.client_order_id !== request.client_order_id) {
      throw new TradeError('trade_invalid_argument', '模拟委托必须对应本时刻胜出的入场候选');
    }

    const sideEffects = {
      run: db.run.bind(db),
      get: db.get.bind(db),
      all: db.all.bind(db),
    } satisfies TradeSqlPort;
    const repository = new TradeRepository(sideEffects, scope);
    const params = [scope.mode, scope.account_id];
    const previous = db.all<IntentRow>(
      `SELECT client_intent_id, state, payload FROM order_intents WHERE mode = ? AND account_id = ?`, params,
    );
    const attempted = previous.some(row => {
      if (row.client_intent_id === execution.intent_id) return true;
      const data = parsePayload(row.payload);
      return data.base_ccy === decision.base_ccy && data.strategy_version === `A-${winner.setup}` &&
        Array.isArray(data.competed_setup_ids) && data.competed_setup_ids.includes(winner.setup_id);
    });
    if (attempted) return { kind: 'duplicate', decision, reason: 'duplicate_intent' };

    const competedSetupIds = input.candidates.filter(candidate =>
      candidate.setup === winner.setup && candidate.state === 'triggered',
    ).map(candidate => candidate.setup_id);
    const payload = JSON.stringify({
      source: 'strategy',
      strategy_version: `A-${winner.setup}`,
      instId: winner.inst_id,
      base_ccy: decision.base_ccy,
      side: request.side,
      order_type: request.order_type,
      competed_setup_ids: competedSetupIds,
    });
    const reserved = input.reserve(repository, winner);
    repository.ensureOrderIntent(scope, execution.intent_id, payload, request.matched_at);
    const finish = (state: string) => db.run(
      `UPDATE order_intents SET state = ?, updated_at = ? WHERE mode = ? AND account_id = ? AND client_intent_id = ?`,
      [state, request.matched_at, ...params, execution.intent_id],
    );
    if (!reserved) {
      finish('risk_rejected');
      return { kind: 'budget_rejected', decision };
    }
    const result = new SandboxExecutor(repository).execute(execution);
    if (result.order.state === 'filled') {
      finish('filled');
      return { kind: 'executed', decision, result };
    }
    const order = { ...result.order, state: 'canceled' };
    repository.updateOrder(scope, order);
    finish(result.fills.length > 0 ? 'reconciled_partial' : 'canceled');
    return { kind: 'executed', decision, result: { ...result, order } };
  });
}

interface CandidateContext {
  readonly occupant: SameCoinOccupant | null;
  readonly slotOwner: SameCoinSetup | 'none';
  readonly productWinner: SameCoinCandidate | null;
  readonly slotReason: SameCoinDecisionReason;
  readonly voidedV01SetupIds: ReadonlySet<string>;
  readonly filledCandidate: SameCoinCandidate | null;
}

function evaluateCandidate(
  candidate: SameCoinCandidate,
  context: CandidateContext,
): SameCoinCandidateOutcome {
  const base = {
    setup: candidate.setup,
    product: candidate.product,
    inst_id: candidate.inst_id,
    base_ccy: candidate.base_ccy,
    direction: candidate.direction,
    retry_other_product_allowed: false as const,
  };

  if (!candidate.setup_enabled) {
    return {
      ...base,
      may_open_entry: false,
      reason: 'setup_disabled',
      detail: '该 setup 未启用自动开仓，只展示不进场',
      domain_code: null,
      role: 'rejected',
    };
  }

  if (!candidate.product_authorized) {
    return {
      ...base,
      may_open_entry: false,
      reason: 'product_not_authorized',
      detail: '该产品未授权，只展示不进场',
      domain_code: 'product_unauthorized',
      role: 'rejected',
    };
  }

  if (candidate.state === 'absent') {
    return {
      ...base,
      may_open_entry: false,
      reason: 'no_active_setup',
      detail: '该 setup 当前不存在，只展示不进场',
      domain_code: null,
      role: 'rejected',
    };
  }

  if (candidate.state === 'ended') {
    return {
      ...base,
      may_open_entry: false,
      reason: 'setup_ended',
      detail: '该 setup 已结束（到期 / 失效 / 取消），不补旧信号',
      domain_code: null,
      role: 'rejected',
    };
  }

  if (candidate.direction === 'short' && candidate.product === 'spot') {
    return {
      ...base,
      may_open_entry: false,
      reason: 'short_not_supported',
      detail: '现货不能执行做空信号，做空必须使用已启用的永续产品',
      domain_code: 'short_not_supported',
      role: 'rejected',
    };
  }

  if (context.occupant !== null) {
    if (context.filledCandidate === candidate) {
      return {
        ...base,
        may_open_entry: false,
        reason: candidate.setup === 'v0.1' ? 'v01_already_filled' : 'v02_already_filled',
        detail: '该 setup 已成交，保留管理现有仓位，不再开新仓',
        domain_code: null,
        role: 'managing',
      };
    }
    if (context.occupant.attribution !== 'strategy_a') {
      return {
        ...base,
        may_open_entry: false,
        reason: nonAOccupancyReason(context.occupant.attribution, context.occupant.kind),
        detail: `该基础币已有${nonAAttributionLabel(context.occupant.attribution)}${context.occupant.kind === 'position' ? '持仓' : '未对清风险订单'}，不新开策略 A 仓`,
        domain_code: null,
        role: 'rejected',
      };
    }
    const kind = context.occupant.kind === 'position' ? ' A 持仓' : '未对清的 A 入场意图';
    return {
      ...base,
      may_open_entry: false,
      reason:
        context.occupant.kind === 'position' ? 'occupied_by_position' : 'occupied_by_intent',
      detail: `该基础币已有策略${kind}占用，同币只允许一笔 A 入场意图或一笔 A 持仓`,
      domain_code: 'duplicate_intent',
      role: 'rejected',
    };
  }

  if (
    candidate.setup === 'v0.1' &&
    context.voidedV01SetupIds.has(candidate.setup_id)
  ) {
    return {
      ...base,
      may_open_entry: false,
      reason: 'v01_requires_new_1h_pullback',
      detail: '该 v0.1 待触发状态已被 v0.2 作废，必须等新的 1h 回撤，不补旧信号',
      domain_code: null,
      role: 'rejected',
    };
  }

  if (context.slotOwner === 'none' || candidate.setup !== context.slotOwner) {
    return {
      ...base,
      may_open_entry: false,
      reason: context.slotReason,
      detail:
        context.slotOwner === 'none'
          ? '当前没有可用 setup，只展示不进场'
          : `${context.slotOwner} 优先，${candidate.setup} 只展示不进场`,
      domain_code: null,
      role: 'rejected',
    };
  }

  if (context.productWinner === null || context.productWinner !== candidate) {
    if (context.productWinner !== null && context.productWinner.product === candidate.product) {
      return {
        ...base,
        may_open_entry: false,
        reason: 'same_product_duplicate',
        detail: '同一产品下同一时刻只保留一个自动位候选',
        domain_code: null,
        role: 'rejected',
      };
    }
    return {
      ...base,
      may_open_entry: false,
      reason: candidate.direction === 'short' ? 'short_not_supported' : 'spot_preferred_same_tier',
      detail:
        candidate.direction === 'short'
          ? '做空只能用永续，败选只展示，不换产品重试'
          : '同级做多优先已授权现货，败选只展示，不换产品重试',
      domain_code: candidate.direction === 'short' ? 'short_not_supported' : null,
      role: 'rejected',
    };
  }

  if (candidate.state === 'triggered') {
    return {
      ...base,
      may_open_entry: true,
      reason: context.slotReason,
      detail: '已触发且该基础币无占用，可以提交这一笔 A 入场意图',
      domain_code: null,
      role: 'entry_allowed',
    };
  }

  return {
    ...base,
    may_open_entry: false,
    reason: context.slotReason,
    detail:
      candidate.state === 'waiting_pullback'
        ? 'v0.2 已确认突破并等待回踩 / 1h 确认，持有自动位但尚未触发'
        : 'v0.1 待触发，持有自动位但尚未触发',
    domain_code: null,
    role: 'slot_holder',
  };
}

// ------------------------------------------------------------------ 回放状态读取

/** 从回放输出读出的 setup 状态。 */
export interface SameCoinSetupReading {
  readonly state: SameCoinSetupState;
  /** setup 标识：v0.1 用 t0 收盘时刻，v0.2 用锚点键。 */
  readonly setup_id: string | null;
  /** v0.2：这一轮是否已确认过突破。 */
  readonly had_confirmed_breakout: boolean;
}

/**
 * 从 v0.1 回放输出读出 setup 状态（只读输出，不重算任何规则）。
 *
 * setup 标识取 `rule_trace` 里最后一次 `intake:1h:<close_time>`（即 t0），
 * 已触发时用 `signal.t0`；两者一致，用它区分「同一个 setup」与「新的 1h 回撤」。
 */
export function readV01SetupState(output: ReplayOutput): SameCoinSetupReading {
  let setupId: string | null = null;
  for (const entry of output.rule_trace) {
    if (entry.startsWith('intake:1h:')) {
      setupId = entry.slice('intake:1h:'.length);
    }
  }
  if (output.signal !== null) {
    setupId = output.signal.t0;
  }
  const state: SameCoinSetupState =
    output.state === 'waiting_pullback'
      ? 'pending_trigger'
      : output.state === 'triggered' || output.state === 'entry_reconciled'
        ? 'triggered'
        : output.state === 'managing_position'
          ? 'filled'
          : output.state === 'ended' || output.state === 'completed' ? 'ended' : 'absent';
  return { state, setup_id: setupId, had_confirmed_breakout: false };
}

/**
 * 从 v0.2 回放输出读出 setup 状态（只读输出，不重算任何规则）。
 *
 * setup 标识取 `setup.anchor_key`；`had_confirmed_breakout` 取 `setup.outcome`：
 * 取消 / 到期都意味着**已经确认过突破**（契约 §10.3 的取消条件都发生在突破之后）。
 */
export function readV02SetupState(output: V02ReplayOutput): SameCoinSetupReading {
  const setup = output.setup;
  const setupId = setup === null || setup.anchor_key === '' ? null : setup.anchor_key;
  const hadConfirmedBreakout =
    setup !== null &&
    (setup.outcome === 'waiting' ||
      setup.outcome === 'triggered' ||
      setup.outcome === 'cancelled_breakout_extension' ||
      setup.outcome === 'cancelled_daily_close' ||
      setup.outcome === 'expired_window');
  const state: SameCoinSetupState =
    output.state === 'waiting_pullback'
      ? 'waiting_pullback'
      : output.state === 'triggered' || output.state === 'entry_reconciled'
        ? 'triggered'
        : output.state === 'managing_position'
          ? 'filled'
          : (output.state === 'ended' || output.state === 'completed') && hadConfirmedBreakout
            ? 'ended'
            : 'absent';
  return { state, setup_id: setupId, had_confirmed_breakout: hadConfirmedBreakout };
}
