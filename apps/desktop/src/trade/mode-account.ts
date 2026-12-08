/**
 * 模式与账户标识（REQ-T2-19 / REQ-G-04）。
 *
 * 口径：
 * - **页面固定显眼地标明当前模式与账户**，不只靠小标签：标识文本同时给
 *   「模式中文名 + 账户名 + 账户标识 + 连接状态 + 是否可执行」，
 *   三种模式的中文名互不相同（沙盘 / 虚拟盘 / 实盘），一眼可区分。
 * - **模式与账户由主进程当前会话决定**：本模块只描述、不切换；
 *   切换模式 = 换一个会话（主进程重新读配置），随后**按新命名空间重新读取**，
 *   不残留上一模式的订单 / 持仓。
 * - **命名空间隔离靠读取边界保证**：`readModeSnapshot()` 只经由绑定该命名空间的
 *   `TradeRepository` 取数，仓储本身按 `(mode, account_id)` 过滤，
 *   因此跨模式取不到上一模式的数据。
 *
 * 本模块是**纯 TypeScript**（契约 §1）：不 import Electron / Node API。
 */

import { scopeLabel } from './modes';
import type { TradeScope, TradingMode } from './modes';
import type {
  LedgerEntryRow,
  OrderRow,
  PositionRow,
  TradeRepository,
  TradingAccountRow,
} from './repository';

/** 三种模式的中文名：互不相同，用于「一眼可区分」的固定标识。 */
export const MODE_LABELS: Readonly<Record<TradingMode, string>> = {
  sandbox: '沙盘',
  demo: '虚拟盘',
  live: '实盘',
};

/** 模式的完整说明（放在标识条里，避免只看一个词误解为实盘）。 */
export const MODE_DESCRIPTIONS: Readonly<Record<TradingMode, string>> = {
  sandbox: '实盘行情沙盘 · 本地模拟撮合与账本',
  demo: 'OKX 虚拟盘 · 本阶段仅展示，未接入',
  live: 'OKX 实盘 · 本阶段仅展示，未接入',
};

/** 连接状态的中文说明。 */
const CONNECTION_LABELS: Readonly<Record<string, string>> = {
  connected: '已连接',
  disabled: '连接已禁用',
  disconnected: '未连接',
  degraded: '连接异常',
};

export interface ModeAccountIdentity {
  readonly mode: TradingMode;
  /** 模式中文名（沙盘 / 虚拟盘 / 实盘）。 */
  readonly mode_label: string;
  /** 模式完整说明。 */
  readonly mode_description: string;
  /** 模式标识的视觉分组，供渲染进程选色（三个取值互不相同）。 */
  readonly mode_tone: TradingMode;
  readonly account_id: string;
  readonly account_display_name: string;
  readonly venue: string;
  readonly connection_state: string;
  readonly connection_label: string;
  /** 是否存在本地模拟执行入口：只有沙盘为真。 */
  readonly executable: boolean;
  readonly execution_label: string;
  /** 页面固定标识条上的一行大字。 */
  readonly badge_text: string;
  /** 命名空间（模式 / 账户标识），用于日志与断言。 */
  readonly namespace: string;
}

export interface DescribeModeAccountInput {
  readonly scope: TradeScope;
  /** 当前命名空间登记的账户行；没有登记时按未登记展示。 */
  readonly account?: TradingAccountRow | undefined;
}

/**
 * 描述当前模式与账户。
 *
 * 「实盘 / 虚拟盘没有本地模拟执行入口」是硬口径：`executable` 只在 `sandbox` 为真，
 * 渲染进程据此隐藏下单 / 撤单 / 平仓入口。
 */
export function describeModeAccount(input: DescribeModeAccountInput): ModeAccountIdentity {
  const { scope } = input;
  const account = input.account;
  const modeLabel = MODE_LABELS[scope.mode];
  const accountName = account?.display_name ?? '未登记账户';
  const connectionState = account?.connection_state ?? 'disabled';
  const connectionLabel = CONNECTION_LABELS[connectionState] ?? '未知连接状态';
  const executable = scope.mode === 'sandbox';

  return {
    mode: scope.mode,
    mode_label: modeLabel,
    mode_description: MODE_DESCRIPTIONS[scope.mode],
    mode_tone: scope.mode,
    account_id: scope.account_id,
    account_display_name: accountName,
    venue: account?.venue ?? 'unknown',
    connection_state: connectionState,
    connection_label: connectionLabel,
    executable,
    execution_label: executable ? '本地模拟执行入口可用' : '本阶段仅展示，无本地执行入口',
    badge_text: `${modeLabel} · ${accountName}`,
    namespace: `${scope.mode}/${scope.account_id}`,
  };
}

export interface ModeSnapshot {
  readonly scope: TradeScope;
  readonly scope_label: string;
  readonly account: TradingAccountRow | undefined;
  readonly orders: readonly OrderRow[];
  readonly positions: readonly PositionRow[];
  readonly ledger_entries: readonly LedgerEntryRow[];
}

/**
 * 按命名空间读取快照。
 *
 * 隔离由仓储的 `WHERE mode = ? AND account_id = ?` 保证：换一个命名空间再读，
 * 拿到的就是该命名空间自己的数据，上一模式的数据不会出现在结果里。
 */
export function readModeSnapshot(
  repository: TradeRepository,
  scope: TradeScope,
): ModeSnapshot {
  repository.assertScope(scope);
  const [account] = repository.listTradingAccounts(scope);
  return {
    scope,
    scope_label: scopeLabel(scope),
    account,
    orders: repository.listOrders(scope),
    positions: repository.listPositions(scope),
    ledger_entries: repository.listLedgerEntries(scope),
  };
}
