/**
 * 沙盘持仓视图（REQ-T2-18）：逐仓展示来源、策略归属、自动管理开关与保护状态。
 *
 * 硬口径：
 * - **归属未知必须明确标注**：没有登记策略归属的仓位一律显示「归属未知（未标注策略）」，
 *   绝不用空值或推测值糊过去。
 * - **未知保护不得显示为已确认安全**：保护状态是三态
 *   `confirmed`（交易所已确认）/ `local_only`（仅本机在线有效）/ `unknown`（未知或未受保护），
 *   `unknown` 的文案里不允许出现「已确认」「安全」「受保护」这类字样。
 *
 * 本模块是**纯 TypeScript**（契约 §1）：不 import Electron / Node API。
 */

import type { PositionRow, ProtectionRow } from './repository';

/** 持仓来源。 */
export type PositionSource = 'manual_sandbox' | 'strategy' | 'external' | 'unknown';

/** 保护状态三态。 */
export type ProtectionStatus = 'confirmed' | 'local_only' | 'unknown';

/**
 * 保护确认来源（契约 §7）：只有 `exchange`（交易所回报）算「交易所已确认」，
 * `sandbox_sim`（本地模拟撮合确认）只能算「仅本机在线有效」。
 */
export const EXCHANGE_CONFIRMATION_SOURCE = 'exchange';
export const LOCAL_CONFIRMATION_SOURCE = 'sandbox_sim';

/** 来源中文标签。 */
export const POSITION_SOURCE_LABELS: Readonly<Record<PositionSource, string>> = {
  manual_sandbox: '手动模拟',
  strategy: '策略成交',
  external: '外部持仓',
  unknown: '来源未知',
};

/** 保护状态中文标签；`unknown` 的文案刻意不含「安全 / 已确认 / 受保护」。 */
export const PROTECTION_STATUS_LABELS: Readonly<Record<ProtectionStatus, string>> = {
  confirmed: '交易所已确认保护',
  local_only: '仅本机在线有效',
  unknown: '未知 / 未确认',
};

/** 归属未知的固定文案（REQ-T2-18「归属不明时明确标注」）。 */
export const UNKNOWN_STRATEGY_LABEL = '归属未知（未标注策略）';

export interface PositionAttribution {
  readonly position_id: string;
  readonly source: PositionSource;
  /** 策略标识；未登记时为 null。 */
  readonly strategy_id: string | null;
  /** 策略名；未登记时为 null。 */
  readonly strategy_label: string | null;
  /** 是否由自动策略管理（自动管理开关）。 */
  readonly auto_managed: boolean;
}

export interface PositionViewRow {
  readonly position_id: string;
  readonly instId: string;
  readonly direction: string;
  readonly state: string;
  readonly quantity: string;
  readonly average_entry_price: string;
  /** 资金占用（保证金）。 */
  readonly margin: string;
  readonly source: PositionSource;
  readonly source_label: string;
  /** 策略归属是否可核对。 */
  readonly strategy_known: boolean;
  readonly strategy_id: string | null;
  /** 策略归属展示文案（未知时是 `UNKNOWN_STRATEGY_LABEL`）。 */
  readonly strategy_label: string;
  /** 自动管理开关。 */
  readonly auto_managed: boolean;
  readonly auto_managed_label: string;
  /** 保护状态三态。 */
  readonly protection_status: ProtectionStatus;
  readonly protection_label: string;
  readonly protection_detail: string;
}

export interface PositionProtectionAssessment {
  readonly status: ProtectionStatus;
  readonly detail: string;
}

/**
 * 评估某笔持仓的保护状态。
 *
 * - 没有保护行 → `unknown`（未受保护）。
 * - 有 `active` 保护且来源是 `exchange`（交易所回报） → `confirmed`。
 * - 有 `active` 保护但来源是 `sandbox_sim`（本地模拟确认） → `local_only`。
 * - 其余（pending / failed / canceled / triggered） → `unknown`，
 *   并在 detail 里写明原因；**不得**因此显示为已确认安全。
 */
export function assessProtectionStatus(
  protections: readonly ProtectionRow[],
): PositionProtectionAssessment {
  if (protections.length === 0) {
    return { status: 'unknown', detail: '没有保护单登记' };
  }

  const active = protections.filter(row => row.state === 'active');
  if (active.length > 0) {
    const exchangeConfirmed = active.some(
      row => row.confirmation_source === EXCHANGE_CONFIRMATION_SOURCE,
    );
    if (exchangeConfirmed) {
      return { status: 'confirmed', detail: '保护单已由交易所确认' };
    }
    return { status: 'local_only', detail: '保护单为本地模拟确认（sandbox_sim），未获交易所确认' };
  }

  const states = [...new Set(protections.map(row => row.state))].sort();
  return {
    status: 'unknown',
    detail: `保护单状态为 ${states.join('、')}，未确认生效`,
  };
}

export interface BuildPositionViewInput {
  readonly positions: readonly PositionRow[];
  readonly protections: readonly ProtectionRow[];
  /** 已登记的归属（手动台账 / 策略台账）。没登记的按「归属未知」展示。 */
  readonly attributions?: readonly PositionAttribution[];
}

/**
 * 构造逐仓视图行。
 *
 * 归属没登记时：
 * - `ownership = 'external'` → 来源「外部持仓」，归属仍是未知（外部仓不属于任何策略）；
 * - `ownership = 'strategy'` → 来源「策略成交」，但**策略归属未知**，
 *   因为只登记了成交来源、没有登记是哪条策略下的单。
 */
export function buildPositionViewRows(input: BuildPositionViewInput): PositionViewRow[] {
  const attributionByPosition = new Map<string, PositionAttribution>();
  for (const attribution of input.attributions ?? []) {
    attributionByPosition.set(attribution.position_id, attribution);
  }

  return input.positions.map(position => {
    const attribution = attributionByPosition.get(position.position_id);
    const source: PositionSource = attribution?.source ?? defaultSource(position);
    const strategyKnown =
      attribution !== undefined &&
      attribution.strategy_id !== null &&
      attribution.strategy_label !== null;
    const autoManaged = attribution?.auto_managed ?? false;
    const protections = input.protections.filter(
      row => row.position_id === position.position_id,
    );
    const protection = assessProtectionStatus(protections);

    return {
      position_id: position.position_id,
      instId: position.instId,
      direction: position.direction,
      state: position.state,
      quantity: position.quantity,
      average_entry_price: position.average_entry_price,
      margin: position.margin,
      source,
      source_label: POSITION_SOURCE_LABELS[source],
      strategy_known: strategyKnown,
      strategy_id: attribution?.strategy_id ?? null,
      strategy_label: strategyKnown
        ? (attribution?.strategy_label as string)
        : UNKNOWN_STRATEGY_LABEL,
      auto_managed: autoManaged,
      auto_managed_label: autoManaged ? '开' : '关',
      protection_status: protection.status,
      protection_label: PROTECTION_STATUS_LABELS[protection.status],
      protection_detail: protection.detail,
    };
  });
}

function defaultSource(position: PositionRow): PositionSource {
  if (position.ownership === 'external') {
    return 'external';
  }
  if (position.ownership === 'strategy') {
    return 'strategy';
  }
  return 'unknown';
}
