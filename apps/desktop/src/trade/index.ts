/**
 * T2 交易领域代码出口。
 *
 * 契约 §1：T2 领域代码是**纯 TypeScript**，不 import Electron / Node API，
 * 可无窗口单测。`scripts/scan-trade-boundary.mjs` 静态锁定这条边界。
 */

export { DECIMAL_SCALE, Decimal, divideUnits, type RoundingMode } from './decimal';
export {
  isTradeError,
  TradeError,
  type TradeErrorCode,
  type TradeErrorDetail,
} from './errors';
export {
  BUY_LIMIT_RATIO,
  ceilToGrid,
  floorToGrid,
  floorToLot,
  nearestToGrid,
  roundStopPrice,
  roundStressTarget,
  roundToTick,
  SELL_LIMIT_RATIO,
  STOP_DISTANCE_LIMIT,
  buildBuyLimitPrice,
  buildSellLimitPrice,
  stopDistanceRatio,
  withinStopDistance,
  type TickDirection,
} from './rounding';
export {
  ACCOUNT_ID_PATTERN,
  TRADING_MODES,
  assertAccountId,
  assertScope,
  assertTradingMode,
  isTradingMode,
  makeScope,
  scopeEquals,
  scopeLabel,
  type TradeScope,
  type TradingMode,
} from './modes';
export {
  matchSandboxOrder,
  type SandboxFill,
  type SandboxFillSlice,
  type SandboxInstrument,
  type SandboxLiquidity,
  type SandboxMatchRequest,
  type SandboxMatchResult,
  type SandboxOrderState,
  type SandboxOrderType,
  type SandboxSide,
} from './sandbox-match';
export {
  applyFillToPosition,
  unrealizedPnl,
  type ApplyFillOptions,
  type FillApplication,
  type PositionDirection,
  type PositionOwnership,
  type PositionSnapshot,
  type PositionState,
} from './position-book';
export {
  AppendOnlyLedger,
  LEDGER_ENTRY_TYPES,
  buildDepositEntry,
  buildFeeEntry,
  buildFundingFeeEntry,
  buildRealizedPnlEntry,
  buildWithdrawalEntry,
  type CashFlowInput,
  type LedgerEntryDraft,
  type LedgerEntryType,
} from './ledger';
export {
  DisabledExchangeTransport,
  type ExchangeCancelRequest,
  type ExchangeOrderAck,
  type ExchangeOrderRequest,
  type ExchangeTransport,
} from './transport';
export {
  TradeRepository,
  type ExitPlanRow,
  type FillRow,
  type LedgerEntryRow,
  type ListFilter,
  type OrderRow,
  type PositionRow,
  type ProtectionRow,
  type RiskStateRow,
  type TradeSqlPort,
  type TradeSqlValue,
  type TradeTransactionalPort,
  type TradingAccountRow,
} from './repository';
export {
  SandboxExecutor,
  type SandboxExecutionInput,
  type SandboxExecutionResult,
} from './sandbox-executor';
export {
  DEFAULT_SINGLE_TRADE_RISK_RATE,
  MAX_SINGLE_TRADE_RISK_RATE,
  MIN_FUNDING_RATE,
  STOP_SLIPPAGE_RATE,
  TOTAL_RISK_LIMIT_RATE,
  planEntry,
  type EntrySizingDetail,
  type EntrySizingFailure,
  type EntrySizingOutcome,
  type EntrySizingReasonCode,
  type EntrySizingRequest,
  type EntrySizingSuccess,
  type EntrySizingUserLimits,
  type FundingInput,
  type SizingBindingConstraint,
  type SizingBudgetBreakdown,
  type SizingLeverage,
  type SizingProduct,
  type SizingQuantityUnit,
  type SizingSide,
} from './sizing';
