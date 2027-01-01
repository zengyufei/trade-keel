/**
 * 资金基数 `T` 与比例预算（契约 §4「资金基数 T 与预算」；产 §2.1「资金基数与比例预算」）。
 *
 * **唯一事实源**：`docs/architecture/t2-execution-contract.md` §4 与
 * `交易策略与产品方案.md` §2.1。本模块只做实现口径落地，**不改写**产品规则，
 * 也不引入新的预算权重。
 *
 * 冻结口径（逐条对应契约 §4）：
 *
 * - `T0` 按模式确定：`live` / `demo` 取交易所账户余额快照（由调用方注入，
 *   本模块**不连接真实余额**）；`sandbox` 才使用默认 `1000 USDT` 的可配置模拟本金。
 * - `T = T0 + 已实现盈亏 + 净入金 − 净出金`；**未实现盈亏不改变 T**
 *   （未实现盈亏由 `position-book.ts` 的 `unrealizedPnl()` 现算，不进本模块）。
 * - 底牌比例 `r ∈ [0, 0.329]`；基础权重固定 `35.7 : 31.4`（**不可各自单独调整**）：
 *   - `day_budget = (1 − r) × T × 35.7 / 67.1`
 *   - `swing_budget = (1 − r) × T × 31.4 / 67.1`
 *   - `reserve = r × T`
 * - 区分 `budget_base`（预算基数）/ `occupied`（订单与持仓占用）/ `remaining`（余量）/
 *   `available_balance`（交易账户可用余额）；占用只扣一次，**不重复计算**。
 * - 日内与波段预算**不互借**；底牌**不进入自动交易**。
 *
 * 全部为纯 TypeScript：不 import Electron / Node API（契约 §1），无时钟、无随机、
 * 无 I/O；时间戳、行为者、请求标识一律由调用方显式传入，便于回放与审计复算。
 *
 * **本票不做**（产 §5.1 的 `E`、停机阈值、单笔尺寸、白名单、订单保护都不在本模块）：
 * - 账户风险基数 `E = max(0, min(day_budget + swing_budget, equity_ex_unrealized))`
 *   属于 REQ-T2-06（#34）；本模块只提供 `day_budget` / `swing_budget` 两个输入量。
 * - 下单数量、止损距离、杠杆等尺寸口径属于 REQ-T2-07（#37，`sizing.ts`）。
 */

import { Decimal } from './decimal';
import { requireNormalizedHaltFlags } from './account-risk';
import { TradeError } from './errors';
import type { AppendOnlyLedger, LedgerEntryDraft } from './ledger';
import { assertScope, makeScope, type TradeScope } from './modes';
import type { RiskStateRow } from './repository';

/** 沙盘初始模拟本金默认值（USDT）；契约 §4「`sandbox` 才使用默认 `1000 USDT`」。 */
export const DEFAULT_SANDBOX_INITIAL_CAPITAL = '1000';

/** 底牌比例下界 `r = 0`（产 §2.1：底牌可压缩至 0%）。 */
export const RESERVE_RATIO_MIN = '0';

/** 底牌比例上界 `r = 32.9%`（产 §2.1 默认值）。 */
export const RESERVE_RATIO_MAX = '0.329';

/**
 * 基础权重（产 §2.1「日内和波段的基础权重固定为 `35.7 : 31.4`，用户不能单独编辑」）。
 *
 * 冻结为不可变对象：日内 / 波段两个权重**只能整体按比例使用**，
 * 不存在「单独调日内权重」或「单独调波段权重」的入口——公共 API 的入参里
 * 只有 `reserve_ratio`（底牌比例），没有任何权重形参。
 */
export const BUDGET_BASE_WEIGHTS: Readonly<{ day: string; swing: string; total: string }> =
  Object.freeze({
    day: '35.7',
    swing: '31.4',
    total: '67.1',
  });

/** 预算桶：日内（策略 A v0.1 用）与波段（策略 A v0.2 用）。两桶**不互借**。 */
export type BudgetBucket = 'day' | 'swing';

/** 占用来源：未成交订单占用，或持仓占用。 */
export type BudgetOccupancySource = 'order' | 'position';

/**
 * 资金基数分解。
 *
 * 契约 §4：`T = T0 + 已实现盈亏 + 净入金 − 净出金`。
 * 已实现盈亏取**净额**（已实现盈亏 + 手续费 + 资金费），
 * 手续费与资金费是已实现支出，扣在同一个「已实现盈亏」口径里，不重复扣。
 */
export interface CapitalBase {
  /** `T0`：初始本金（沙盘为可配置模拟本金；实盘 / 虚拟盘为账户余额快照）。 */
  readonly initial_capital: Decimal;
  /** 已实现盈亏净额（已实现盈亏 + 手续费 + 资金费）。 */
  readonly realized_pnl: Decimal;
  /** 净入金（正数）。 */
  readonly net_deposit: Decimal;
  /** 净出金（正数，公式里是减项）。 */
  readonly net_withdrawal: Decimal;
  /** `T`：资金基数。 */
  readonly total: Decimal;
}

export interface CapitalBaseInput {
  readonly initial_capital: string;
  readonly realized_pnl: string;
  readonly net_deposit: string;
  readonly net_withdrawal: string;
}

export interface CapitalBaseFromLedgerInput {
  readonly initial_capital: string;
  readonly ledger: AppendOnlyLedger;
}

function toDecimal(value: string | Decimal): Decimal {
  return value instanceof Decimal ? value : Decimal.parse(value);
}

function requireNonNegative(value: Decimal, name: string): Decimal {
  if (value.isNegative()) {
    throw new TradeError('trade_invalid_argument', `${name}不能为负数`, { field: name });
  }
  return value;
}

/**
 * 资金基数 `T`。
 *
 * ```text
 * T = T0 + 已实现盈亏 + 净入金 − 净出金
 * ```
 *
 * **未实现盈亏不在入参里**，因此不可能被计入 `T`（契约 §4）。
 */
export function computeCapitalBase(input: CapitalBaseInput): CapitalBase {
  const initialCapital = requireNonNegative(
    toDecimal(input.initial_capital),
    'initial_capital',
  );
  const realizedPnl = toDecimal(input.realized_pnl);
  const netDeposit = requireNonNegative(toDecimal(input.net_deposit), 'net_deposit');
  const netWithdrawal = requireNonNegative(toDecimal(input.net_withdrawal), 'net_withdrawal');
  const total = initialCapital.add(realizedPnl).add(netDeposit).subtract(netWithdrawal);
  return {
    initial_capital: initialCapital,
    realized_pnl: realizedPnl,
    net_deposit: netDeposit,
    net_withdrawal: netWithdrawal,
    total,
  };
}

/**
 * 从**只追加账本**推导资金基数。
 *
 * 账本口径（`ledger.ts` 的符号约定）：
 * - `realized_pnl` 是已实现盈亏本身（可正可负）；
 * - `fee` / `funding_fee` 是负数（费用从权益里扣）；
 * - `deposit` 是正数，`withdrawal` 是负数。
 *
 * 因此「已实现盈亏净额」= `realized_pnl + fee + funding_fee`，
 * 「净出金」取 `withdrawal` 合计的绝对值。
 */
export function capitalBaseFromLedger(input: CapitalBaseFromLedgerInput): CapitalBase {
  let realizedPnl = Decimal.ZERO;
  let netDeposit = Decimal.ZERO;
  let netWithdrawal = Decimal.ZERO;
  for (const entry of input.ledger.entries()) {
    const amount = ledgerAmount(entry);
    if (entry.entry_type === 'deposit') netDeposit = netDeposit.add(amount);
    else if (entry.entry_type === 'withdrawal') netWithdrawal = netWithdrawal.subtract(amount);
    else realizedPnl = realizedPnl.add(amount);
  }
  return computeCapitalBase({
    initial_capital: input.initial_capital,
    realized_pnl: realizedPnl.toString(),
    net_deposit: netDeposit.toString(),
    net_withdrawal: netWithdrawal.toString(),
  });
}

function ledgerAmount(entry: Pick<LedgerEntryDraft, 'entry_type' | 'currency' | 'amount'>): Decimal {
  if (entry.currency !== 'USDT') {
    throw new TradeError('trade_invalid_argument', '预算账本必须以 USDT 计价', { field: 'currency' });
  }
  const amount = Decimal.parse(entry.amount);
  switch (entry.entry_type) {
    case 'realized_pnl':
    case 'funding_fee':
      return amount;
    case 'fee':
    case 'withdrawal':
      if (!amount.isPositive()) return amount;
      break;
    case 'deposit':
      if (amount.isPositive()) return amount;
      break;
  }
  throw new TradeError('trade_invalid_argument', '预算账本条目非法', { field: 'entry' });
}

/** 预算分配（预算基数 + 底牌）。 */
export interface BudgetAllocation {
  /** 预算基数 `T`。 */
  readonly capital_base: Decimal;
  /** 底牌比例 `r`。 */
  readonly reserve_ratio: Decimal;
  /** 底牌金额 `r × max(0, T)`（**不进入自动交易**）。 */
  readonly reserve_amount: Decimal;
  /** 日内预算基数 `(1 − r) × max(0, T) × 35.7 / 67.1`。 */
  readonly day_budget: Decimal;
  /** 波段预算基数 `(1 − r) × max(0, T) × 31.4 / 67.1`。 */
  readonly swing_budget: Decimal;
  /**
   * 取整残差：`max(0, T) − (day + swing + reserve)`。
   *
   * 日内与波段在 8 位精度向下取整，避免把底牌分给自动交易；残差不分配。
   */
  readonly rounding_residual: Decimal;
}

export interface BudgetAllocationInput {
  readonly capital_base: string | Decimal;
  readonly reserve_ratio: string | Decimal;
}

/**
 * 底牌比例校验：`r ∈ [0, 32.9%]`（产 §2.1：底牌默认 32.9%，可压缩至 0%）。
 */
export function assertReserveRatio(ratio: Decimal): Decimal {
  const minimum = Decimal.parse(RESERVE_RATIO_MIN);
  const maximum = Decimal.parse(RESERVE_RATIO_MAX);
  if (ratio.compare(minimum) < 0 || ratio.compare(maximum) > 0) {
    throw new TradeError('trade_invalid_argument', '底牌比例必须落在 0%～32.9% 之间', {
      reserve_ratio_min: RESERVE_RATIO_MIN,
      reserve_ratio_max: RESERVE_RATIO_MAX,
    });
  }
  return ratio;
}

/**
 * 按契约 §4 分配正资金，`T ≤ 0` 时可分配资金为零，快照仍保留实际 `T`。
 *
 * ```text
 * day_budget   = (1 − r) × T × 35.7 / 67.1
 * swing_budget = (1 − r) × T × 31.4 / 67.1
 * reserve      = r × T
 * ```
 *
 * 权重来自冻结常量 `BUDGET_BASE_WEIGHTS`，**不接受外部传入**——
 * 底牌释放出来的比例只能按 `35.7 : 31.4` 整体重新分配。
 */
export function allocateBudget(input: BudgetAllocationInput): BudgetAllocation {
  const capitalBase = toDecimal(input.capital_base);
  const allocatable = Decimal.max(Decimal.ZERO, capitalBase);
  const reserveRatio = assertReserveRatio(toDecimal(input.reserve_ratio));
  const weights = BUDGET_BASE_WEIGHTS;

  const tradableRatio = Decimal.ONE.subtract(reserveRatio);
  // 中间量标度：8 + 8 + 8 = 24，正好在定点上限内；除法一次回到 8 位小数。
  const dayBudget = tradableRatio
    .multiply(allocatable)
    .multiply(Decimal.parse(weights.day))
    .divide(Decimal.parse(weights.total), 'floor');
  const swingBudget = tradableRatio
    .multiply(allocatable)
    .multiply(Decimal.parse(weights.swing))
    .divide(Decimal.parse(weights.total), 'floor');
  const reserveAmount = reserveRatio.multiply(allocatable).roundToScale(8, 'half_up');
  const residual = allocatable
    .subtract(dayBudget)
    .subtract(swingBudget)
    .subtract(reserveAmount);

  return {
    capital_base: capitalBase,
    reserve_ratio: reserveRatio,
    reserve_amount: reserveAmount,
    day_budget: dayBudget,
    swing_budget: swingBudget,
    rounding_residual: residual,
  };
}

/** 一笔预算占用（承诺）。 */
export interface BudgetCommitment {
  /**
   * 承诺标识：**订单转持仓后保持不变**。
   *
   * 同一笔本金先以未成交订单占用、成交后转为持仓占用时，二者共用同一个
   * `commitment_id`，因此占用只被计一次（产 §2.1「自有本金已被订单或持仓
   * 占用时，在分配基数中计一次，在对应预算余量中扣一次」）。
   */
  readonly commitment_id: string;
  readonly bucket: BudgetBucket;
  readonly source: BudgetOccupancySource;
  /** 订单号 / 持仓号等关联标识（只作展示与排查，不参与计算）。 */
  readonly reference_id: string;
  /** 占用的本金（保证金口径）。 */
  readonly amount: Decimal;
}

export interface BudgetCommitmentInput {
  readonly commitment_id: string;
  readonly bucket: BudgetBucket;
  readonly source: BudgetOccupancySource;
  readonly reference_id: string;
  readonly amount: string;
}

function assertBucket(bucket: string): BudgetBucket {
  if (bucket !== 'day' && bucket !== 'swing') {
    throw new TradeError('trade_invalid_argument', '预算桶只能是日内或波段', { field: 'bucket' });
  }
  return bucket;
}

/**
 * 预算占用账。
 *
 * 只保留「当前仍占用」的承诺：`commit` 同 `commitment_id` 是**覆盖**而不是累加，
 * `release` 才真正释放。占用额按桶分开，日内与波段互不占用对方的额度。
 */
export class BudgetOccupancyLedger {
  private readonly commitments = new Map<string, BudgetCommitment>();

  /** 登记 / 更新一笔占用。同一 `commitment_id` 重复登记不会重复计数。 */
  commit(input: BudgetCommitmentInput): BudgetCommitment {
    if (typeof input.commitment_id !== 'string' || input.commitment_id.length === 0) {
      throw new TradeError('trade_invalid_argument', '占用承诺必须有标识', {
        field: 'commitment_id',
      });
    }
    const amount = requireNonNegative(toDecimal(input.amount), 'amount');
    const bucket = assertBucket(input.bucket);
    if (input.source !== 'order' && input.source !== 'position') {
      throw new TradeError('trade_invalid_argument', '占用来源非法', { field: 'source' });
    }
    const previous = this.commitments.get(input.commitment_id);
    if (previous && previous.bucket !== bucket) {
      throw new TradeError('trade_invalid_argument', '既有占用不能跨预算桶转移', { field: 'bucket' });
    }
    const commitment: BudgetCommitment = {
      commitment_id: input.commitment_id,
      bucket,
      source: input.source,
      reference_id: input.reference_id,
      amount,
    };
    this.commitments.set(commitment.commitment_id, commitment);
    return commitment;
  }

  /** 释放一笔占用；返回是否真的释放了。 */
  release(commitmentId: string): boolean {
    return this.commitments.delete(commitmentId);
  }

  /** 某个桶当前占用的本金合计。 */
  occupied(bucket: BudgetBucket): Decimal {
    let sum = Decimal.ZERO;
    for (const commitment of this.commitments.values()) {
      if (commitment.bucket === bucket) {
        sum = sum.add(commitment.amount);
      }
    }
    return sum;
  }

  /** 全部桶当前占用的本金合计。 */
  totalOccupied(): Decimal {
    let sum = Decimal.ZERO;
    for (const commitment of this.commitments.values()) {
      sum = sum.add(commitment.amount);
    }
    return sum;
  }

  /** 当前仍占用的承诺（按登记顺序）。 */
  list(): readonly BudgetCommitment[] {
    return [...this.commitments.values()];
  }
}

/** 预算占用与余量摘要。 */
export interface BudgetOccupancySummary {
  readonly day_occupied: Decimal;
  readonly swing_occupied: Decimal;
  readonly total_occupied: Decimal;
  readonly day_remaining: Decimal;
  readonly swing_remaining: Decimal;
}

/**
 * 重算原因（可解释、可审计）。
 *
 * 这些**不是**契约 §9.2 的领域码（领域码只从 `reason_code` 出口，见 §9.3）；
 * 它们是「为什么重算」的说明，写在审计事件的 `payload` 里。
 */
export type BudgetRecomputeReason =
  | 'initial'
  | 'reserve_ratio_changed'
  | 'initial_capital_changed'
  | 'realized_pnl'
  | 'deposit'
  | 'withdrawal'
  | 'occupancy_changed'
  | 'available_balance_synced'
  | 'manual_refresh';

/**
 * 审计动作。
 *
 * 只有**配置变更**（底牌比例、初始本金）对应契约 §9.1 已有的 `config.change`；
 * 由账本驱动的重算不写配置变更事件——它们的事实源是只追加的 `ledger_entries`
 * 与占用承诺，`recompute_record` 里用 `ledger_reference` 指回那条账本行。
 */
export type BudgetAuditAction = 'config.change' | null;

/** 预算状态摘要（审计事件的 `before_state` / `after_state`）。 */
export interface BudgetStateDigest {
  readonly initial_capital: string;
  readonly realized_pnl: string;
  readonly net_cash_flow: string;
  readonly capital_base: string;
  readonly reserve_ratio: string;
  readonly reserve_amount: string;
  readonly day_budget: string;
  readonly swing_budget: string;
  readonly day_occupied: string;
  readonly swing_occupied: string;
  readonly day_remaining: string;
  readonly swing_remaining: string;
  readonly total_occupied: string;
  readonly available_balance: string;
}

/** 状态差异（逐字段，可解释）。 */
export interface BudgetChange {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}

/** 一次重算的留痕。 */
export interface BudgetRecomputeRecord {
  readonly scope: TradeScope;
  /** 行为者：`user` / `system` / `strategy_a` / `strategy_b`（契约 §9.1）。 */
  readonly actor: string;
  readonly occurred_at: string;
  readonly request_id: string;
  readonly recompute_reason: BudgetRecomputeReason;
  /** 人可读的原因说明（只含数字与计数，不含账户内容）。 */
  readonly reason_detail: string;
  readonly audit_action: BudgetAuditAction;
  /** 触发重算的账本行标识（账本驱动时给出；配置变更时为 `null`）。 */
  readonly ledger_reference: string | null;
  readonly before_state: BudgetStateDigest;
  readonly after_state: BudgetStateDigest;
  readonly changes: readonly BudgetChange[];
}

/** 预算快照：基数、预算、占用、余量、可用余额一次说清。 */
export interface BudgetSnapshot {
  readonly scope: TradeScope;
  readonly capital_base: CapitalBase;
  readonly allocation: BudgetAllocation;
  readonly occupancy: BudgetOccupancySummary;
  /** 交易账户可用余额（与 `T` 是两套口径，见 §5.1）。 */
  readonly available_balance: Decimal;
  readonly recompute_reason: BudgetRecomputeReason;
  readonly recomputed_at: string;
  readonly last_record: BudgetRecomputeRecord | null;
}

/** 可用余额来源。 */
export type AvailableBalanceSource = 'sandbox_derived' | 'external';

export interface CapitalBudgetOptions {
  /** `T0`。沙盘可配置；实盘 / 虚拟盘必须由调用方注入账户余额快照。 */
  readonly initial_capital?: string;
  /** 底牌比例 `r`，默认 `0.329`（产 §2.1 默认值）。 */
  readonly reserve_ratio?: string;
  /**
   * 可用余额来源：
   * - `sandbox_derived`：由本模块推导（`T − 已占用`），模拟账户口径；
   * - `external`：由调用方从账户快照注入（实盘 / 虚拟盘）。
   */
  readonly available_balance_source?: AvailableBalanceSource;
}

interface BudgetOperationContext {
  readonly occurred_at: string;
  readonly actor: string;
  readonly request_id: string;
}

export interface ConfigureBudgetInput extends BudgetOperationContext {
  readonly initial_capital?: string;
  readonly reserve_ratio?: string;
}

export interface CashFlowOperationInput extends BudgetOperationContext {
  readonly amount: string;
  /** 触发本次重算的账本行标识。 */
  readonly ledger_reference?: string | null;
}

export interface CommitOccupancyInput extends BudgetOperationContext, BudgetCommitmentInput {}

export interface ReleaseOccupancyInput extends BudgetOperationContext {
  readonly commitment_id: string;
}

export interface SetAvailableBalanceInput extends BudgetOperationContext {
  readonly amount: string;
}

const DIGEST_FIELDS: readonly (keyof BudgetStateDigest)[] = [
  'initial_capital',
  'realized_pnl',
  'net_cash_flow',
  'capital_base',
  'reserve_ratio',
  'reserve_amount',
  'day_budget',
  'swing_budget',
  'day_occupied',
  'swing_occupied',
  'day_remaining',
  'swing_remaining',
  'total_occupied',
  'available_balance',
];

function diffDigest(
  before: BudgetStateDigest,
  after: BudgetStateDigest,
): readonly BudgetChange[] {
  const changes: BudgetChange[] = [];
  for (const field of DIGEST_FIELDS) {
    const previous = before[field];
    const next = after[field];
    if (previous !== next) {
      changes.push({ field, before: previous, after: next });
    }
  }
  return changes;
}

/**
 * 单个命名空间的预算账本（契约 §3 隔离 + §4 预算）。
 *
 * 一个实例只服务一个 `(mode, account_id)`；所有写操作的第一个参数都是作用域，
 * 与绑定作用域不一致 → 抛 `trade_scope_violation`（与 `TradeRepository` 同一纪律）。
 *
 * 账本**只保留当前值 + 只追加的重算留痕**：重算留痕能回答「为什么变」，
 * 但历史值不参与当前预算计算。
 */
export class CapitalBudgetBook {
  readonly scope: TradeScope;

  private initialCapital: Decimal;
  private reserveRatio: Decimal;
  private realizedPnl: Decimal = Decimal.ZERO;
  private netDeposit: Decimal = Decimal.ZERO;
  private netWithdrawal: Decimal = Decimal.ZERO;
  private readonly occupancyLedger = new BudgetOccupancyLedger();
  private readonly availableBalanceSource: AvailableBalanceSource;
  private externalAvailableBalance: Decimal = Decimal.ZERO;
  private recomputeReason: BudgetRecomputeReason = 'initial';
  private recomputedAt: string = '';
  private lastRecord: BudgetRecomputeRecord | null = null;
  private readonly records: BudgetRecomputeRecord[] = [];
  private readonly appliedLedgerEntries = new Set<string>();

  constructor(scope: TradeScope, options: CapitalBudgetOptions = {}) {
    this.scope = Object.freeze(makeScope(scope.mode, scope.account_id));
    this.availableBalanceSource =
      options.available_balance_source ??
      (scope.mode === 'sandbox' ? 'sandbox_derived' : 'external');

    if (options.initial_capital === undefined) {
      if (scope.mode !== 'sandbox') {
        // 实盘 / 虚拟盘的 T0 是交易所账户余额快照，本模块不连接真实余额，
        // 必须由调用方显式注入（契约 §4）。
        throw new TradeError(
          'trade_invalid_argument',
          '非沙盘模式的初始本金必须由调用方注入账户余额快照',
          { mode: scope.mode },
        );
      }
      this.initialCapital = Decimal.parse(DEFAULT_SANDBOX_INITIAL_CAPITAL);
    } else {
      this.initialCapital = requireNonNegative(
        toDecimal(options.initial_capital),
        'initial_capital',
      );
    }
    this.reserveRatio = assertReserveRatio(
      toDecimal(options.reserve_ratio ?? RESERVE_RATIO_MAX),
    );
  }

  private assertScope(scope: TradeScope): void {
    assertScope(scope, this.scope);
  }

  /** 消费同作用域已记账的事实。同一账本行只影响一次 T。 */
  applyLedgerEntry(
    scope: TradeScope,
    entry: TradeScope & LedgerEntryDraft,
    context: BudgetOperationContext,
  ): BudgetSnapshot {
    this.assertScope(scope);
    this.assertScope(entry);
    if (this.scope.mode !== 'sandbox') {
      throw new TradeError('trade_mode_not_executable', '仅沙盘可消费模拟账本');
    }
    if (this.appliedLedgerEntries.has(entry.entry_id)) return this.snapshot(scope);
    const amount = ledgerAmount(entry);
    const input = { ...context, ledger_reference: entry.entry_id, amount: amount.toString() };
    const snapshot = entry.entry_type === 'deposit'
      ? this.applyDeposit(scope, input)
      : entry.entry_type === 'withdrawal'
        ? this.applyWithdrawal(scope, { ...input, amount: amount.negate().toString() })
        : this.applyRealizedPnl(scope, input);
    this.appliedLedgerEntries.add(entry.entry_id);
    return snapshot;
  }

  private currentCapitalBase(): CapitalBase {
    return computeCapitalBase({
      initial_capital: this.initialCapital.toString(),
      realized_pnl: this.realizedPnl.toString(),
      net_deposit: this.netDeposit.toString(),
      net_withdrawal: this.netWithdrawal.toString(),
    });
  }

  private assertCapitalAfterDebit(overrides: {
    readonly initial_capital?: Decimal;
    readonly net_withdrawal?: Decimal;
  }): void {
    const candidate = computeCapitalBase({
      initial_capital: (overrides.initial_capital ?? this.initialCapital).toString(),
      realized_pnl: this.realizedPnl.toString(),
      net_deposit: this.netDeposit.toString(),
      net_withdrawal: (overrides.net_withdrawal ?? this.netWithdrawal).toString(),
    });
    if (candidate.total.isNegative()) {
      throw new TradeError('trade_invalid_argument', '操作后资金基数为负数', {
        field: 'capital_base',
      });
    }
  }

  private currentAllocation(): BudgetAllocation {
    return allocateBudget({
      capital_base: this.currentCapitalBase().total,
      reserve_ratio: this.reserveRatio,
    });
  }

  private currentAvailableBalance(capitalBase: CapitalBase): Decimal {
    if (this.availableBalanceSource === 'external') {
      return this.externalAvailableBalance;
    }
    // 沙盘口径：模拟账户可用余额 = 资金基数 − 已被订单 / 持仓占用的本金。
    const free = capitalBase.total.subtract(this.occupancyLedger.totalOccupied());
    return free.isNegative() ? Decimal.ZERO : free;
  }

  private currentSummary(allocation: BudgetAllocation): BudgetOccupancySummary {
    const dayOccupied = this.occupancyLedger.occupied('day');
    const swingOccupied = this.occupancyLedger.occupied('swing');
    const hasCapital = allocation.capital_base.isPositive();
    return {
      day_occupied: dayOccupied,
      swing_occupied: swingOccupied,
      total_occupied: this.occupancyLedger.totalOccupied(),
      day_remaining: hasCapital ? allocation.day_budget.subtract(dayOccupied) : Decimal.ZERO,
      swing_remaining: hasCapital ? allocation.swing_budget.subtract(swingOccupied) : Decimal.ZERO,
    };
  }

  private digest(
    capitalBase: CapitalBase,
    allocation: BudgetAllocation,
    summary: BudgetOccupancySummary,
    availableBalance: Decimal,
  ): BudgetStateDigest {
    return {
      initial_capital: capitalBase.initial_capital.toString(),
      realized_pnl: capitalBase.realized_pnl.toString(),
      net_cash_flow: capitalBase.net_deposit.subtract(capitalBase.net_withdrawal).toString(),
      capital_base: capitalBase.total.toString(),
      reserve_ratio: allocation.reserve_ratio.toString(),
      reserve_amount: allocation.reserve_amount.toString(),
      day_budget: allocation.day_budget.toString(),
      swing_budget: allocation.swing_budget.toString(),
      day_occupied: summary.day_occupied.toString(),
      swing_occupied: summary.swing_occupied.toString(),
      day_remaining: summary.day_remaining.toString(),
      swing_remaining: summary.swing_remaining.toString(),
      total_occupied: summary.total_occupied.toString(),
      available_balance: availableBalance.toString(),
    };
  }

  private record(
    context: BudgetOperationContext,
    reason: BudgetRecomputeReason,
    reasonDetail: string,
    auditAction: BudgetAuditAction,
    ledgerReference: string | null,
    before: BudgetStateDigest,
    after: BudgetStateDigest,
  ): BudgetRecomputeRecord {
    const entry: BudgetRecomputeRecord = {
      scope: this.scope,
      actor: context.actor,
      occurred_at: context.occurred_at,
      request_id: context.request_id,
      recompute_reason: reason,
      reason_detail: reasonDetail,
      audit_action: auditAction,
      ledger_reference: ledgerReference,
      before_state: before,
      after_state: after,
      changes: diffDigest(before, after),
    };
    this.records.push(entry);
    this.lastRecord = entry;
    this.recomputeReason = reason;
    this.recomputedAt = context.occurred_at;
    return entry;
  }

  /** 配置变更（底牌比例 / 初始本金）；返回重算后的快照。 */
  configure(scope: TradeScope, input: ConfigureBudgetInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    const nextRatio = input.reserve_ratio === undefined
      ? this.reserveRatio
      : assertReserveRatio(toDecimal(input.reserve_ratio));
    const nextCapital = input.initial_capital === undefined
      ? this.initialCapital
      : requireNonNegative(toDecimal(input.initial_capital), 'initial_capital');
    if (nextCapital.compare(this.initialCapital) < 0) {
      this.assertCapitalAfterDebit({ initial_capital: nextCapital });
    }

    let reason: BudgetRecomputeReason = 'manual_refresh';
    let detail = '手动刷新预算';
    let auditAction: BudgetAuditAction = null;

    if (input.reserve_ratio !== undefined) {
      const next = nextRatio;
      if (!next.equals(this.reserveRatio)) {
        detail = `底牌比例 ${this.reserveRatio.toString()} → ${next.toString()}`;
        this.reserveRatio = next;
        reason = 'reserve_ratio_changed';
        auditAction = 'config.change';
      }
    }
    if (input.initial_capital !== undefined) {
      const next = nextCapital;
      if (!next.equals(this.initialCapital)) {
        detail =
          detail === '手动刷新预算'
            ? `初始本金 ${this.initialCapital.toString()} → ${next.toString()}`
            : `${detail}；初始本金 ${this.initialCapital.toString()} → ${next.toString()}`;
        this.initialCapital = next;
        reason = 'initial_capital_changed';
        auditAction = 'config.change';
      }
    }

    return this.recompute(input, reason, detail, auditAction, before);
  }

  /** 当前状态的摘要（变更前的 `before_state`）。 */
  private currentDigest(): BudgetStateDigest {
    const capitalBase = this.currentCapitalBase();
    const allocation = this.currentAllocation();
    return this.digest(
      capitalBase,
      allocation,
      this.currentSummary(allocation),
      this.currentAvailableBalance(capitalBase),
    );
  }

  /** 已实现模拟盈亏直接改变 `T`，包括将其降到零以下的已实现亏损。 */
  applyRealizedPnl(scope: TradeScope, input: CashFlowOperationInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    const amount = toDecimal(input.amount);
    this.realizedPnl = this.realizedPnl.add(amount);
    const detail = `已实现盈亏 ${amount.toString()}`;
    return this.recompute(
      input,
      'realized_pnl',
      detail,
      null,
      before,
      input.ledger_reference ?? null,
    );
  }

  /** 模拟入金：**改变 T**。 */
  applyDeposit(scope: TradeScope, input: CashFlowOperationInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    const amount = requireNonNegative(toDecimal(input.amount), 'amount');
    this.netDeposit = this.netDeposit.add(amount);
    const detail = `入金 ${amount.toString()}`;
    return this.recompute(
      input,
      'deposit',
      detail,
      null,
      before,
      input.ledger_reference ?? null,
    );
  }

  /** 模拟出金：**改变 T**。 */
  applyWithdrawal(scope: TradeScope, input: CashFlowOperationInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    const amount = requireNonNegative(toDecimal(input.amount), 'amount');
    const nextWithdrawal = this.netWithdrawal.add(amount);
    this.assertCapitalAfterDebit({ net_withdrawal: nextWithdrawal });
    this.netWithdrawal = nextWithdrawal;
    const detail = `出金 ${amount.toString()}`;
    return this.recompute(
      input,
      'withdrawal',
      detail,
      null,
      before,
      input.ledger_reference ?? null,
    );
  }

  /** 登记 / 更新一笔占用（订单或持仓）。 */
  commitOccupancy(scope: TradeScope, input: CommitOccupancyInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    this.occupancyLedger.commit({
      commitment_id: input.commitment_id,
      bucket: input.bucket,
      source: input.source,
      reference_id: input.reference_id,
      amount: input.amount,
    });
    const detail = `占用变更 ${input.source} ${input.bucket} ${Decimal.parse(input.amount).toString()}`;
    return this.recompute(input, 'occupancy_changed', detail, null, before);
  }

  /** 释放一笔占用。 */
  releaseOccupancy(scope: TradeScope, input: ReleaseOccupancyInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    const released = this.occupancyLedger.release(input.commitment_id);
    const detail = released ? '释放占用' : '释放占用（无记录）';
    return this.recompute(input, 'occupancy_changed', detail, null, before);
  }

  /** 注入账户可用余额（实盘 / 虚拟盘的交易所快照口径）。 */
  setAvailableBalance(scope: TradeScope, input: SetAvailableBalanceInput): BudgetSnapshot {
    this.assertScope(scope);
    const before = this.currentDigest();
    this.externalAvailableBalance = requireNonNegative(toDecimal(input.amount), 'amount');
    const detail = `可用余额同步 ${this.externalAvailableBalance.toString()}`;
    return this.recompute(input, 'available_balance_synced', detail, null, before);
  }

  private recompute(
    context: BudgetOperationContext,
    reason: BudgetRecomputeReason,
    detail: string,
    auditAction: BudgetAuditAction,
    before: BudgetStateDigest,
    ledgerReference: string | null = null,
  ): BudgetSnapshot {
    const capitalBase = this.currentCapitalBase();
    const allocation = this.currentAllocation();
    const summary = this.currentSummary(allocation);
    const availableBalance = this.currentAvailableBalance(capitalBase);
    const after = this.digest(capitalBase, allocation, summary, availableBalance);
    this.record(context, reason, detail, auditAction, ledgerReference, before, after);
    return this.buildSnapshot();
  }

  private buildSnapshot(): BudgetSnapshot {
    const capitalBase = this.currentCapitalBase();
    const allocation = this.currentAllocation();
    const summary = this.currentSummary(allocation);
    return {
      scope: this.scope,
      capital_base: capitalBase,
      allocation,
      occupancy: summary,
      available_balance: this.currentAvailableBalance(capitalBase),
      recompute_reason: this.recomputeReason,
      recomputed_at: this.recomputedAt,
      last_record: this.lastRecord,
    };
  }

  /** 当前快照。 */
  snapshot(scope: TradeScope): BudgetSnapshot {
    this.assertScope(scope);
    return this.buildSnapshot();
  }

  /** 重算留痕（只追加）。 */
  history(): readonly BudgetRecomputeRecord[] {
    return this.records.slice();
  }

  /**
   * 同作用域、同状态的深拷贝（#261 A2）。
   *
   * 供预算配置入口在候选副本上预演 `configure`：审计写失败时原账本零触碰。
   * 只复制当前状态与重算留痕，不改公式、不改校验口径、零 IO、不读时钟；
   * `Decimal` 不可变直接复用，占用账本逐条重新登记，留痕 / 已消费账本行 /
   * `lastRecord` 使用独立副本，副本与原账本后续操作互不影响。
   */
  clone(): CapitalBudgetBook {
    const copy = new CapitalBudgetBook(this.scope, {
      initial_capital: this.initialCapital.toString(),
      reserve_ratio: this.reserveRatio.toString(),
      available_balance_source: this.availableBalanceSource,
    });
    copy.realizedPnl = this.realizedPnl;
    copy.netDeposit = this.netDeposit;
    copy.netWithdrawal = this.netWithdrawal;
    copy.externalAvailableBalance = this.externalAvailableBalance;
    for (const commitment of this.occupancyLedger.list()) {
      copy.occupancyLedger.commit({
        commitment_id: commitment.commitment_id,
        bucket: commitment.bucket,
        source: commitment.source,
        reference_id: commitment.reference_id,
        amount: commitment.amount.toString(),
      });
    }
    copy.recomputeReason = this.recomputeReason;
    copy.recomputedAt = this.recomputedAt;
    for (const entry of this.records) {
      copy.records.push({
        scope: copy.scope,
        actor: entry.actor,
        occurred_at: entry.occurred_at,
        request_id: entry.request_id,
        recompute_reason: entry.recompute_reason,
        reason_detail: entry.reason_detail,
        audit_action: entry.audit_action,
        ledger_reference: entry.ledger_reference,
        before_state: { ...entry.before_state },
        after_state: { ...entry.after_state },
        changes: entry.changes.map(change => ({ ...change })),
      });
    }
    const lastIndex = this.lastRecord === null ? -1 : this.records.indexOf(this.lastRecord);
    copy.lastRecord = lastIndex >= 0 ? (copy.records[lastIndex] ?? null) : null;
    for (const entryId of this.appliedLedgerEntries) {
      copy.appliedLedgerEntries.add(entryId);
    }
    return copy;
  }
}

/** 可用性判定（只查对应预算桶的余量 + 账户可用余额）。 */
export interface BudgetAvailabilityRequest {
  readonly bucket: BudgetBucket;
  readonly amount: string;
}

/**
 * 可用性拒绝原因码：取自契约 §9.2 已有的领域码，**不新增同义拼写**。
 */
export type BudgetAvailabilityReasonCode = 'risk_budget_exhausted' | 'risk_insufficient_balance';

export interface BudgetAvailabilityDecision {
  readonly allowed: boolean;
  readonly reason_code: BudgetAvailabilityReasonCode | null;
  /** 该桶的预算余量。 */
  readonly bucket_remaining: string;
  /** 账户可用余额。 */
  readonly available_balance: string;
  /** 脱敏说明：只描述缺口大小，不回显账户内容。 */
  readonly detail: string;
}

/**
 * 下单前的预算可用性判定（产 §2.1「每次下单同时检查对应预算余量与
 * OKX 交易账户实际可用余额」）。
 *
 * 只查**指定桶**的余量：日内桶耗尽不会动用波段额度，反之亦然（**不互借**）。
 * 底牌不在任何桶里，因此天然不会进入自动交易。
 */
export function checkBudgetAvailability(
  snapshot: BudgetSnapshot,
  request: BudgetAvailabilityRequest,
): BudgetAvailabilityDecision {
  const bucket = assertBucket(request.bucket);
  const amount = toDecimal(request.amount);
  if (amount.isNegative()) {
    throw new TradeError('trade_invalid_argument', '金额不能为负数', { field: 'amount' });
  }
  const remaining =
    bucket === 'day' ? snapshot.occupancy.day_remaining : snapshot.occupancy.swing_remaining;
  const available = snapshot.available_balance;
  const capitalExhausted = !snapshot.capital_base.total.isPositive();

  if (capitalExhausted || !available.isPositive()) {
    return {
      allowed: false,
      reason_code: 'risk_insufficient_balance',
      bucket_remaining: remaining.toString(),
      available_balance: available.toString(),
      detail: capitalExhausted ? '资金基数已耗尽' : '账户可用余额已耗尽',
    };
  }
  if (amount.compare(remaining) > 0) {
    return {
      allowed: false,
      reason_code: 'risk_budget_exhausted',
      bucket_remaining: remaining.toString(),
      available_balance: available.toString(),
      detail: `${bucket === 'day' ? '日内' : '波段'}预算余量不足`,
    };
  }
  if (amount.compare(available) > 0) {
    return {
      allowed: false,
      reason_code: 'risk_insufficient_balance',
      bucket_remaining: remaining.toString(),
      available_balance: available.toString(),
      detail: '账户可用余额不足',
    };
  }
  return {
    allowed: true,
    reason_code: null,
    bucket_remaining: remaining.toString(),
    available_balance: available.toString(),
    detail: '预算余量与可用余额均充足',
  };
}

/** `risk_state` 里由本票负责的字段之外、必须由风险子系统提供的字段。 */
export interface RiskStateRiskFields {
  readonly day_anchor: string;
  readonly week_anchor: string;
  readonly high_water: string;
  readonly halt_flags: string | null;
  readonly updated_at: string;
}

/**
 * 把预算快照装配成 `risk_state` 行（契约 §8）。
 *
 * 只填本票负责的字段：`base_equity`（`T0`）、`ratio`（`r`）、`total_equity`（`T`）、
 * `realized_pnl`、`net_deposit`（净入金 = 入金 − 出金）、`day_reserved` / `swing_reserved`
 * （占用）。`day_anchor` / `week_anchor` / `high_water` / `halt_flags` 属于 REQ-T2-06，
 * **由调用方显式提供**，本模块不发明这些值。
 */
export function toRiskStateRow(
  scope: TradeScope,
  snapshot: BudgetSnapshot,
  risk: RiskStateRiskFields,
): RiskStateRow {
  assertScope(scope, snapshot.scope);
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    base_equity: snapshot.capital_base.initial_capital.toString(),
    ratio: snapshot.allocation.reserve_ratio.toString(),
    total_equity: snapshot.capital_base.total.toString(),
    realized_pnl: snapshot.capital_base.realized_pnl.toString(),
    net_deposit: snapshot.capital_base.net_deposit
      .subtract(snapshot.capital_base.net_withdrawal)
      .toString(),
    day_reserved: snapshot.occupancy.day_occupied.toString(),
    swing_reserved: snapshot.occupancy.swing_occupied.toString(),
    day_anchor: risk.day_anchor,
    week_anchor: risk.week_anchor,
    high_water: risk.high_water,
    halt_flags: requireNormalizedHaltFlags(risk.halt_flags),
    updated_at: risk.updated_at,
  };
}

export function toBudgetConfigAuditEvent(record: BudgetRecomputeRecord, eventId: string) {
  if (record.audit_action !== 'config.change') return null;
  return {
    ...record.scope,
    event_id: eventId,
    actor: record.actor,
    occurred_at: record.occurred_at,
    request_id: record.request_id,
    action: record.audit_action,
    entity_type: 'config',
    entity_id: 'capital_budget',
    before_state: JSON.stringify(record.before_state),
    after_state: JSON.stringify(record.after_state),
    payload: JSON.stringify({ recompute_reason: record.recompute_reason, changes: record.changes }),
  };
}
