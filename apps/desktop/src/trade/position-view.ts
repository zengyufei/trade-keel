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
 * 保护确认来源（契约 §7 / #62 契约 §1.1）：只有 `exchange`（交易所回报）算「交易所已确认」，
 * `sandbox_sim`（沙盘本地模拟确认）与 `demo_sim`（虚拟盘本地模拟确认）只能算「仅本机在线有效」。
 */
export const EXCHANGE_CONFIRMATION_SOURCE = 'exchange';
export const LOCAL_CONFIRMATION_SOURCE = 'sandbox_sim';
export const DEMO_LOCAL_CONFIRMATION_SOURCE = 'demo_sim';

/**
 * 确认来源 → 保护状态三态的**白名单**映射。
 *
 * 白名单（而不是「非 exchange 即 local_only」的默认分支）是为了保证：
 * 虚拟盘保护永远不会被显示成沙盘来源，未知来源也不会被默认当成「仅本机有效」。
 */
export const CONFIRMATION_SOURCE_STATUS: Readonly<
  Record<string, { readonly status: ProtectionStatus; readonly detail: string }>
> = {
  exchange: { status: 'confirmed', detail: '保护单已由交易所确认' },
  sandbox_sim: { status: 'local_only', detail: '沙盘本地模拟确认（sandbox_sim），未获交易所确认' },
  demo_sim: { status: 'local_only', detail: '虚拟盘本地模拟确认（demo_sim），未获交易所确认' },
};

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

/** 单一保护来源的三态呈现（#200 裁定二：混合来源才分列）。 */
export interface PositionProtectionSourceView {
  /** 实际确认来源（`confirmation_source` 原值）。 */
  readonly source: string;
  /** 该来源自己的三态。 */
  readonly status: ProtectionStatus;
  readonly label: string;
  readonly detail: string;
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
  /**
   * 逐来源明细（#200 裁定二）：**只有同一持仓的 `active` 保护行出现多个不同实际来源时**
   * 才存在；单来源（含多条同源）与没有 `active` 保护都不带这个字段，既有响应结构不变。
   */
  readonly protection_sources?: readonly PositionProtectionSourceView[] | undefined;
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
 * - 有 `active` 保护但来源是 `sandbox_sim` / `demo_sim`（本地模拟确认） → `local_only`，
 *   且文案按来源区分（沙盘 / 虚拟盘），不得把虚拟盘写成沙盘来源。
 * - 其余（pending / failed / canceled / triggered / 未知来源） → `unknown`，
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
    const sources = [...new Set(active.map(row => row.confirmation_source))];
    const known = sources.map(source => ({ source, mapped: CONFIRMATION_SOURCE_STATUS[source] }));
    if (known.some(entry => entry.mapped?.status === 'confirmed')) {
      return { status: 'confirmed', detail: '保护单已由交易所确认' };
    }
    const localDetails = known
      .filter(entry => entry.mapped !== undefined && entry.mapped.status === 'local_only')
      .map(entry => (entry.mapped as { readonly detail: string }).detail);
    if (localDetails.length > 0) {
      // 多个本地来源同时存在时逐条列出，避免把虚拟盘来源混进沙盘文案里。
      return { status: 'local_only', detail: localDetails.join('；') };
    }
    // 生效保护但来源不在白名单内 → 未知，不得默认当成「仅本机在线有效」。
    return {
      status: 'unknown',
      detail: '保护单确认来源不在已知范围内，未确认生效',
    };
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
 * 逐来源明细（#200 裁定二）：同一持仓的 `active` 保护行出现**多个不同实际来源**时才分列。
 *
 * - 单一来源（哪怕有多条同源 `active` 行）→ 返回 `undefined`，既有响应结构与文案不变；
 * - 没有 `active` 行 → `undefined`（不新增分区）；
 * - 每个来源各自按既有白名单映射三态：只有 `exchange` 是「交易所已确认」，
 *   `sandbox_sim` / `demo_sim` 是「仅本机在线有效」并保留「未获交易所确认」的否定文案，
 *   未知来源一律 `unknown`，不得显示为安全。
 */
export function assessProtectionSources(
  protections: readonly ProtectionRow[],
): readonly PositionProtectionSourceView[] | undefined {
  const active = protections.filter(row => row.state === 'active');
  const sources = [...new Set(active.map(row => row.confirmation_source))];
  if (sources.length <= 1) return undefined;
  return sources.map(source => {
    const mapped = CONFIRMATION_SOURCE_STATUS[source];
    if (mapped === undefined) {
      return {
        source,
        status: 'unknown' as ProtectionStatus,
        label: PROTECTION_STATUS_LABELS.unknown,
        detail: '保护单确认来源不在已知范围内，未确认生效',
      };
    }
    return {
      source,
      status: mapped.status,
      label: PROTECTION_STATUS_LABELS[mapped.status],
      detail: mapped.detail,
    };
  });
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
    const sources = assessProtectionSources(protections);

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
      // 只有混合来源才带这个字段；单来源时属性根本不存在（响应结构不变）。
      ...(sources === undefined ? {} : { protection_sources: sources }),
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
