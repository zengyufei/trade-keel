/**
 * 已实现账本（契约 §7「ledger_entries」与 §4「未实现盈亏不改变 T」）。
 *
 * 账本**只追加**：没有 update / delete 入口，落库层另有触发器兜底。
 *
 * 符号约定：`amount` 是有符号十进制——
 * - 正数 = 权益增加（入金、正的已实现盈亏）；
 * - 负数 = 权益减少（手续费、资金费、出金、负的已实现盈亏）。
 *
 * 账本只记**已实现**口径：已实现盈亏、手续费、资金费、入出金。
 * 未实现盈亏由 `position-book.ts` 的 `unrealizedPnl()` 现算，不进账本。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import type { SandboxFill } from './sandbox-match';

export type LedgerEntryType = 'realized_pnl' | 'fee' | 'funding_fee' | 'deposit' | 'withdrawal';

export const LEDGER_ENTRY_TYPES: readonly LedgerEntryType[] = [
  'realized_pnl',
  'fee',
  'funding_fee',
  'deposit',
  'withdrawal',
];

export interface LedgerEntryDraft {
  readonly entry_id: string;
  readonly entry_type: LedgerEntryType;
  /** 有符号金额（十进制字符串）。 */
  readonly amount: string;
  readonly currency: string;
  readonly instId: string | null;
  /** 关联标识（成交号、仓位号、外部流水号…）。 */
  readonly reference_id: string | null;
  readonly occurred_at: string;
}

export interface CashFlowInput {
  readonly entry_id: string;
  readonly currency: string;
  /** 金额（正数=deposit，负数=withdrawal）。 */
  readonly amount: string;
  readonly occurred_at: string;
  readonly reference_id?: string | null;
}

function assertType(entryType: LedgerEntryType): void {
  if (!LEDGER_ENTRY_TYPES.includes(entryType)) {
    throw new TradeError('trade_invalid_argument', '账本条目类型非法', { entry_type: entryType });
  }
}

/** 手续费条目：费用从权益里扣，金额记负。 */
export function buildFeeEntry(fill: SandboxFill): LedgerEntryDraft {
  const fee = Decimal.parse(fill.fee_amount);
  return {
    entry_id: `${fill.fill_id}-fee`,
    entry_type: 'fee',
    amount: fee.negate().toString(),
    currency: fill.fee_currency,
    instId: fill.instId,
    reference_id: fill.fill_id,
    occurred_at: fill.filled_at,
  };
}

/** 已实现盈亏条目：平仓成交产生，金额为盈亏本身（费用另记一条）。 */
export function buildRealizedPnlEntry(fill: SandboxFill, realizedPnl: Decimal): LedgerEntryDraft {
  return {
    entry_id: `${fill.fill_id}-pnl`,
    entry_type: 'realized_pnl',
    amount: realizedPnl.toString(),
    currency: fill.fee_currency,
    instId: fill.instId,
    reference_id: fill.fill_id,
    occurred_at: fill.filled_at,
  };
}

/** 资金费条目：按结算周期记一笔，金额为负（支出）。 */
export function buildFundingFeeEntry(input: {
  readonly entry_id: string;
  readonly currency: string;
  readonly amount: string;
  readonly occurred_at: string;
  readonly instId?: string | null;
  readonly reference_id?: string | null;
}): LedgerEntryDraft {
  const amount = Decimal.parse(input.amount);
  return {
    entry_id: input.entry_id,
    entry_type: 'funding_fee',
    amount: (amount.isPositive() ? amount.negate() : amount).toString(),
    currency: input.currency,
    instId: input.instId ?? null,
    reference_id: input.reference_id ?? null,
    occurred_at: input.occurred_at,
  };
}

/** 入金条目。 */
export function buildDepositEntry(input: CashFlowInput): LedgerEntryDraft {
  const amount = Decimal.parse(input.amount);
  if (!amount.isPositive()) {
    throw new TradeError('trade_invalid_argument', '入金金额必须为正', { field: 'amount' });
  }
  return {
    entry_id: input.entry_id,
    entry_type: 'deposit',
    amount: amount.toString(),
    currency: input.currency,
    instId: null,
    reference_id: input.reference_id ?? null,
    occurred_at: input.occurred_at,
  };
}

/** 出金条目。 */
export function buildWithdrawalEntry(input: CashFlowInput): LedgerEntryDraft {
  const amount = Decimal.parse(input.amount);
  if (!amount.isPositive()) {
    throw new TradeError('trade_invalid_argument', '出金金额必须为正', { field: 'amount' });
  }
  return {
    entry_id: input.entry_id,
    entry_type: 'withdrawal',
    amount: amount.negate().toString(),
    currency: input.currency,
    instId: null,
    reference_id: input.reference_id ?? null,
    occurred_at: input.occurred_at,
  };
}

/**
 * 只追加的内存账本。
 *
 * 刻意**不提供** update / delete：契约 §7 要求账本只追加、不改历史行。
 */
export class AppendOnlyLedger {
  private readonly items: LedgerEntryDraft[] = [];

  append(entry: LedgerEntryDraft): void {
    assertType(entry.entry_type);
    if (this.items.some((existing) => existing.entry_id === entry.entry_id)) {
      throw new TradeError('trade_duplicate_id', '账本条目标识重复', {
        entry_id_length: entry.entry_id.length,
      });
    }
    this.items.push(entry);
  }

  entries(): readonly LedgerEntryDraft[] {
    return this.items;
  }

  /** 某一类条目的合计（已实现口径）。 */
  totalByType(entryType: LedgerEntryType): Decimal {
    return this.items
      .filter((entry) => entry.entry_type === entryType)
      .reduce((sum, entry) => sum.add(Decimal.parse(entry.amount)), Decimal.ZERO);
  }

  /** 账本净额（已实现盈亏 + 费用 + 资金费 + 出入金）。 */
  net(): Decimal {
    return this.items.reduce((sum, entry) => sum.add(Decimal.parse(entry.amount)), Decimal.ZERO);
  }
}
