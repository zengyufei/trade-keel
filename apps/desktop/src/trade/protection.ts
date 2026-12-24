/**
 * 保护单生命周期与覆盖口径（REQ-T2-09；契约 §6、§7「protection」、§9.2）。
 *
 * 本模块的四条硬纪律：
 *
 * 1. **本地模拟语义**：`confirmation_source` 由**模式**决定——沙盘恒为 `sandbox_sim`，
 *    虚拟盘恒为 `demo_sim`（#62 新增的「原生止盈止损」本地模拟语义）。本模块不接交易所、
 *    不声称 OKX 已确认（源方案 §3.1.1「只有 OKX 回报确认生效的保护才算交易所托管」）。
 *    `exchange` 只作为状态映射的白名单成员存在，任何本地路径都产不出它。
 * 2. **确定性保护标识**：`protection_id = sha256(mode|account_id|position_id|kind|epoch)[:32]`。
 *    同一份成交证据重放必然得到同一个 id，因此「不重复建保护」靠的是**确定性键**，
 *    不是内存状态。
 * 3. **覆盖数量只来自已对清成交**：`fills` 里已记录、且与订单回报对清的成交才算数；
 *    未对清的成交不计入。`uncovered_quantity > 0` 即 `protection_unconfirmed`。
 * 4. **只收紧不放宽**：触发价只允许朝「更不利方向的反方向」移动；候选被拒时**保留原保护**，
 *    不写库、不覆盖原行。
 *
 * 原因码纪律：领域码只用契约 §9.2 里的 `protection_unconfirmed`；收紧 / 拒绝等判定
 * 结果用本模块自己的 `decision` 结构化字段表达，**不新增领域原因码拼写**（契约 §9.2.1）。
 * `protections.reason_code` 只写 `protection_unconfirmed` 或 null。
 *
 * 纯 TypeScript：不得 import Electron / Node API（契约 §1）。SHA-256 在本文件内实现，
 * 因为 `node:crypto` 属于被静态扫描禁止的 Node 能力。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import { parseInstrument } from './instrument-authorization';
import { assertScope, type TradeScope } from './modes';
import type {
  AuditEventRow,
  FillRow,
  OrderRow,
  PositionRow,
  ProtectionRow,
  TradeSqlPort,
  TradeRepository,
} from './repository';

// ------------------------------------------------------------------ 取值集合

/**
 * 保护确认来源的三值（契约 §1.1）。
 *
 * - `sandbox_sim`：沙盘本地模拟撮合确认；
 * - `demo_sim`：虚拟盘本地模拟的「原生止盈止损」语义确认（#62 新增）；
 * - `exchange`：真实 OKX 回报确认（**本票不可达**）。
 *
 * 三者**不得互相顶替**：虚拟盘路径不得产出 `exchange`，也不得以任何模拟手段
 * 合成 `exchange` 落库。
 */
export const PROTECTION_CONFIRMATION_SOURCES = ['sandbox_sim', 'demo_sim', 'exchange'] as const;
export type ProtectionConfirmationSource = (typeof PROTECTION_CONFIRMATION_SOURCES)[number];

/** 本机沙盘模拟撮合确认（既有取值，保持不变）。 */
export const PROTECTION_CONFIRMATION_SOURCE = 'sandbox_sim' as const;

/** 虚拟盘本地模拟的「原生止盈止损」语义确认（#62 新增）。 */
export const DEMO_PROTECTION_CONFIRMATION_SOURCE = 'demo_sim' as const;

/** 真实 OKX 回报确认：本票不存在该路径，只作为状态映射的白名单成员存在。 */
export const EXCHANGE_PROTECTION_CONFIRMATION_SOURCE = 'exchange' as const;

/**
 * 模式 → 本地模拟确认来源。
 *
 * 沙盘写 `sandbox_sim`、虚拟盘写 `demo_sim`；实盘**没有**本地模拟语义，
 * 返回 `null`（调用方必须拒绝写保护，不得把实盘标成沙盘来源）。
 */
export function localConfirmationSourceForMode(mode: string): ProtectionConfirmationSource | null {
  if (mode === 'sandbox') return 'sandbox_sim';
  if (mode === 'demo') return 'demo_sim';
  return null;
}


/** 契约 §7 / 迁移 v3 冻结的三种保护类型。 */
export const PROTECTION_KINDS = ['stop_loss', 'take_profit', 'trailing_stop'] as const;
export type ProtectionKind = (typeof PROTECTION_KINDS)[number];

/** 契约 §7 的保护状态机取值（含 `triggered`，由后续票推进）。 */
export const PROTECTION_STATES = [
  'none',
  'pending',
  'active',
  'triggered',
  'failed',
  'canceled',
] as const;
export type ProtectionState = (typeof PROTECTION_STATES)[number];

/** 只有覆盖实际已成交量的确认才算 `active`。 */
export const PROTECTION_COVERING_STATES: readonly ProtectionState[] = ['active'];

/**
 * 允许的状态迁移：`none → pending → active → triggered`，
 * 以及 `pending / active → failed / canceled`。
 */
const ALLOWED_TRANSITIONS: Readonly<Record<ProtectionState, readonly ProtectionState[]>> = {
  none: ['pending'],
  pending: ['active', 'failed', 'canceled'],
  active: ['triggered', 'failed', 'canceled'],
  triggered: [],
  failed: [],
  canceled: [],
};

export function canTransitionProtection(from: ProtectionState, to: ProtectionState): boolean {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

/** 非法迁移直接抛参数层码（契约 §9.2.1）。 */
export function assertProtectionTransition(from: ProtectionState, to: ProtectionState): void {
  if (!canTransitionProtection(from, to)) {
    throw new TradeError('trade_invalid_argument', '保护状态迁移非法', {
      from_state: from,
      to_state: to,
    });
  }
}

// -------------------------------------------------------------------- SHA-256

const SHA256_ROUND_CONSTANTS: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** UTF-8 字节序列（不依赖 TextEncoder，保持纯 TypeScript）。 */
function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      index += 1;
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * SHA-256 的十六进制摘要（FIPS 180-4）。
 *
 * 保护标识的确定性依赖它：同样的输入在任何机器、任何进程里都必须得到同样的字节。
 */
export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes, 0);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const schedule = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      schedule[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const recent = schedule[index - 15] as number;
      const late = schedule[index - 2] as number;
      const sigma0 = (rotateRight(recent, 7) ^ rotateRight(recent, 18) ^ (recent >>> 3)) >>> 0;
      const sigma1 = (rotateRight(late, 17) ^ rotateRight(late, 19) ^ (late >>> 10)) >>> 0;
      schedule[index] =
        ((schedule[index - 16] as number) + sigma0 + (schedule[index - 7] as number) + sigma1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let index = 0; index < 64; index += 1) {
      const big1 = (rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)) >>> 0;
      const choose = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 =
        (h + big1 + choose + (SHA256_ROUND_CONSTANTS[index] as number) + (schedule[index] as number)) >>>
        0;
      const big0 = (rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)) >>> 0;
      const majority = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (big0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0'))
    .join('');
}

// -------------------------------------------------------------- 确定性保护标识

/** 保护标识的长度（SHA-256 十六进制前 32 位）。 */
export const PROTECTION_ID_LENGTH = 32;

export interface ProtectionIdentity {
  readonly mode: string;
  readonly account_id: string;
  readonly position_id: string;
  readonly kind: ProtectionKind;
  /** 该持仓第几次进入 `opening/open`（从 1 开始）。 */
  readonly epoch: number;
}

/**
 * 保护标识的**唯一**生成规则：`sha256(mode|account_id|position_id|kind|epoch)[:32]`。
 *
 * 写死这条规则是为了让「不重复建保护」可被证明：同一份成交证据重放得到同一个 id，
 * 数据库里只会有一行。
 */
export function computeProtectionId(identity: ProtectionIdentity): string {
  if (!Number.isInteger(identity.epoch) || identity.epoch < 0) {
    throw new TradeError('trade_invalid_argument', '开仓轮次序号必须是非负整数', {
      field: 'epoch',
    });
  }
  const material = [
    identity.mode,
    identity.account_id,
    identity.position_id,
    identity.kind,
    String(identity.epoch),
  ].join('|');
  return sha256Hex(material).slice(0, PROTECTION_ID_LENGTH);
}

// ------------------------------------------------------------------ 成交回放

/** 回放成交所需的最小字段（`FillRow` 满足本接口）。 */
export interface FillEvidence {
  readonly fill_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: string;
  readonly quantity: string;
  readonly price: string;
  readonly filled_at: string;
}

export interface FillReplay {
  /** 当前仍敞口的净数量（恒为非负；空仓为 0）。 */
  readonly open_quantity: string;
  /** 本轮入场成交量合计。 */
  readonly entry_quantity: string;
  /** 本轮平仓成交量合计。 */
  readonly closed_quantity: string;
  /** 开仓轮次序号：第几次从空仓进入持仓（从 1 开始；从未开仓为 0）。 */
  readonly epoch: number;
  readonly direction: 'long' | 'short' | null;
  /** 最后一笔成交价（按 `filled_at`、`fill_id` 升序的最后一笔）。 */
  readonly last_fill_price: string | null;
}

function compareFills(left: FillEvidence, right: FillEvidence): number {
  if (left.filled_at !== right.filled_at) {
    return left.filled_at < right.filled_at ? -1 : 1;
  }
  if (left.fill_id === right.fill_id) {
    return 0;
  }
  return left.fill_id < right.fill_id ? -1 : 1;
}

function signOf(value: Decimal): -1 | 0 | 1 {
  const comparison = value.compare(Decimal.ZERO);
  return comparison;
}

/**
 * 按时间升序回放成交，还原当前敞口、入场/平仓量与开仓轮次。
 *
 * 「一轮」= 净头寸从 0 变为非 0，或反向翻转（跨过 0）。这与 `positions.opened_at`
 * 与审计事件里「进入 `opening/open`」的次数同源，但成交表是**可复算的事实源**，
 * 不依赖审计事件是否写全。
 */
export function replayFills(fills: readonly FillEvidence[]): FillReplay {
  const ordered = [...fills].sort(compareFills);
  let net = Decimal.ZERO;
  let epoch = 0;
  let entry = Decimal.ZERO;
  let closed = Decimal.ZERO;
  let lastFillPrice: string | null = null;

  for (const fill of ordered) {
    const quantity = Decimal.parse(fill.quantity);
    if (!quantity.isPositive()) {
      throw new TradeError('trade_invalid_argument', '成交数量必须为正数', { field: 'quantity' });
    }
    const delta = fill.side === 'buy' ? quantity : quantity.negate();
    const before = net;
    const after = before.add(delta);
    const beforeSign = signOf(before);
    const afterSign = signOf(after);

    if (beforeSign === 0) {
      // 从空仓开仓：新的一轮。
      epoch += 1;
      entry = quantity;
      closed = Decimal.ZERO;
    } else if (afterSign === 0) {
      // 全部平掉：本轮结束，下一次开仓会开新一轮。
      closed = closed.add(before.abs());
    } else if (beforeSign !== afterSign) {
      // 反向翻转：旧仓全部平掉，余量反手开新仓。
      epoch += 1;
      closed = before.abs();
      entry = quantity.subtract(before.abs());
    } else if (signOf(delta) === beforeSign) {
      entry = entry.add(quantity);
    } else {
      closed = closed.add(Decimal.min(before.abs(), quantity));
    }

    net = after;
    lastFillPrice = fill.price;
  }

  const direction = net.isPositive() ? 'long' : net.isNegative() ? 'short' : null;
  return {
    open_quantity: net.abs().toString(),
    entry_quantity: entry.toString(),
    closed_quantity: closed.toString(),
    epoch,
    direction,
    last_fill_price: lastFillPrice,
  };
}

// ------------------------------------------------------------------ 成交对清

export interface OrderEvidence {
  readonly client_order_id: string;
  readonly state: string;
  readonly quantity: string;
  readonly filled_quantity: string;
}

export interface FillReconciliation {
  /** 已与订单回报对清的成交（唯一可以计入保护覆盖的来源）。 */
  /** 未对清的成交：订单回报没跟上，或订单仍停在 `new`。 */
  readonly reconciled: readonly FillEvidence[];
  readonly unreconciled: readonly FillEvidence[];
  readonly by_order: readonly {
    readonly client_order_id: string;
    readonly recorded_quantity: string;
    readonly reported_quantity: string;
    readonly order_state: string | null;
    readonly reconciled: boolean;
  }[];
}

/**
 * 判定哪些成交「已与订单回报对清」。
 *
 * 一笔成交算对清，当且仅当：
 * 1. 它所属的订单存在；
 * 2. 订单状态已离开 `new` / `open`；
 * 3. 订单声称的 `filled_quantity` 不小于该订单**已记录的成交量合计**。
 *
 * 不满足的成交一律不计入保护覆盖数量（源方案 §3.1.1「先对账再确认保护」）。
 */
export function reconcileFills(
  fills: readonly FillEvidence[],
  orders: readonly OrderEvidence[],
): FillReconciliation {
  const orderById = new Map<string, OrderEvidence>();
  for (const order of orders) {
    orderById.set(order.client_order_id, order);
  }
  const recordedByOrder = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = recordedByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    recordedByOrder.set(fill.client_order_id, current.add(Decimal.parse(fill.quantity)));
  }

  const reconciled: FillEvidence[] = [];
  const unreconciled: FillEvidence[] = [];
  for (const fill of fills) {
    const order = orderById.get(fill.client_order_id);
    const recorded = recordedByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    const reported = order === undefined ? Decimal.ZERO : Decimal.parse(order.filled_quantity);
    const ok =
      order !== undefined &&
      order.state !== 'new' &&
      order.state !== 'open' &&
      reported.compare(recorded) >= 0;
    if (ok) {
      reconciled.push(fill);
    } else {
      unreconciled.push(fill);
    }
  }

  const byOrder = [...recordedByOrder.entries()]
    .map(([clientOrderId, recorded]) => {
      const order = orderById.get(clientOrderId);
      const reported = order === undefined ? Decimal.ZERO : Decimal.parse(order.filled_quantity);
      return {
        client_order_id: clientOrderId,
        recorded_quantity: recorded.toString(),
        reported_quantity: reported.toString(),
        order_state: order?.state ?? null,
        reconciled:
          order !== undefined && order.state !== 'new' && order.state !== 'open' &&
          reported.compare(recorded) >= 0,
      };
    })
    .sort((left, right) =>
      left.client_order_id === right.client_order_id
        ? 0
        : left.client_order_id < right.client_order_id
          ? -1
          : 1,
    );

  return { reconciled, unreconciled, by_order: byOrder };
}

// ------------------------------------------------------------------ 覆盖口径

export interface ProtectionCoverage {
  /** 已对清的成交量（可被保护覆盖的上限）。 */
  readonly filled_quantity: string;
  /** 已被 `active` 保护覆盖的数量。 */
  readonly covered_quantity: string;
  /** 缺口 = `filled_quantity − covered_quantity`（恒非负）。 */
  readonly uncovered_quantity: string;
}

export function computeCoverage(filled: Decimal, covered: Decimal): ProtectionCoverage {
  const gap = filled.subtract(covered);
  return {
    filled_quantity: filled.toString(),
    covered_quantity: covered.toString(),
    uncovered_quantity: gap.isPositive() ? gap.toString() : Decimal.ZERO.toString(),
  };
}

/** 覆盖缺口大于 0 时唯一的领域原因码（契约 §9.2 执行组）。 */
export type ProtectionReasonCode = 'protection_unconfirmed';

export interface ProtectionAssessment {
  readonly position_id: string;
  readonly kind: ProtectionKind;
  readonly protection_id: string;
  readonly epoch: number;
  /** 该确定性键下的保护状态；没有行时为 `none`。 */
  readonly state: ProtectionState;
  readonly coverage: ProtectionCoverage;
  readonly confirmed: boolean;
  readonly reason_code: ProtectionReasonCode | null;
}

export interface AssessProtectionInput {
  readonly identity: ProtectionIdentity;
  readonly filled_quantity: Decimal;
  readonly protections: readonly ProtectionRow[];
}

/**
 * 评估某个 `(position, kind, epoch)` 的保护覆盖情况（纯函数，不写库）。
 *
 * 只有 `state = 'active'` 的保护计入覆盖；`pending` 是**正常中间态**，只报告不判缺口。
 */
export function assessProtection(input: AssessProtectionInput): ProtectionAssessment {
  const protectionId = computeProtectionId(input.identity);
  // 同一 (position, kind, epoch) 只有一行保护：只有这一行的 `active` 状态计入覆盖。
  // 旧轮次遗留的 `active` 行**不**计入（否则会跨轮次重复覆盖），宁少勿多。
  const row = input.protections.find(candidate => candidate.protection_id === protectionId);
  const covered =
    row !== undefined && PROTECTION_COVERING_STATES.includes(row.state as ProtectionState)
      ? Decimal.parse(row.quantity)
      : Decimal.ZERO;
  const coverage = computeCoverage(input.filled_quantity, covered);
  const uncovered = Decimal.parse(coverage.uncovered_quantity);
  const state: ProtectionState = row === undefined ? 'none' : (row.state as ProtectionState);
  return {
    position_id: input.identity.position_id,
    kind: input.identity.kind,
    protection_id: protectionId,
    epoch: input.identity.epoch,
    state,
    coverage,
    confirmed: !uncovered.isPositive(),
    reason_code: uncovered.isPositive() ? 'protection_unconfirmed' : null,
  };
}

// ------------------------------------------------------------------ 只收紧

/** 收紧判定结果；这是**判定标签**，不是领域原因码。 */
export type ProtectionTightenDecision =
  | 'tightened'
  | 'unchanged'
  | 'rejected_would_loosen'
  | 'rejected_wrong_side'
  | 'not_found';

export interface ProtectionTightenRequest {
  readonly scope: TradeScope;
  readonly position_id: string;
  readonly kind: ProtectionKind;
  readonly direction: 'long' | 'short';
  readonly candidate_trigger_price: string;
  /** `trailing_stop` 必填：最新成交价，用于「候选仍在正确一侧」判定。 */
  readonly last_fill_price?: string;
  readonly now: string;
  /** 必填审计上下文（操作者 + 关联请求标识）。 */
  readonly audit: ProtectionAuditContext;
}

export interface ProtectionTightenOutcome {
  readonly decision: ProtectionTightenDecision;
  /** 是否真的改了库（拒绝时为 false，原保护保持不动）。 */
  readonly applied: boolean;
  readonly protection_id: string | null;
  readonly previous_trigger_price: string | null;
  /** 生效触发价：拒绝时等于原值（保留原保护）。 */
  readonly trigger_price: string | null;
  /** 只放计数，不回显价格 / 数量 / 费率。 */
  readonly detail: Readonly<Record<string, number>>;
}

/**
 * 逐方向收紧不等式（任务冻结的口径表）。
 *
 * | 类型 | 允许 | 拒绝 |
 * | long 止损 / 止盈 / trailing 锚点 | `new > old` | `new <= old`（相等记 `unchanged`）|
 * | short 止损 / 止盈 / trailing 锚点 | `new < old` | `new >= old` |
 *
 * `trailing_stop` 额外要求候选价仍在最新成交价的正确一侧：
 * long 锚点必须低于最新成交价，short 锚点必须高于最新成交价。
 */
export function evaluateTightening(input: {
  readonly kind: ProtectionKind;
  readonly direction: 'long' | 'short';
  readonly previous_trigger_price: string;
  readonly candidate_trigger_price: string;
  readonly last_fill_price?: string;
}): { readonly decision: ProtectionTightenDecision; readonly comparison: -1 | 0 | 1 } {
  const previous = Decimal.parse(input.previous_trigger_price);
  const candidate = Decimal.parse(input.candidate_trigger_price);
  if (!previous.isPositive() || !candidate.isPositive()) {
    throw new TradeError('trade_invalid_argument', '触发价必须为正数', {
      field: 'trigger_price',
    });
  }
  const comparison = candidate.compare(previous);

  if (input.kind === 'trailing_stop') {
    if (input.last_fill_price === undefined) {
      throw new TradeError('trade_invalid_argument', 'trailing 锚点判定必须提供最新成交价', {
        field: 'last_fill_price',
      });
    }
    const lastFill = Decimal.parse(input.last_fill_price);
    const correctSide =
      input.direction === 'long'
        ? candidate.compare(lastFill) < 0
        : candidate.compare(lastFill) > 0;
    if (!correctSide) {
      return { decision: 'rejected_wrong_side', comparison };
    }
  }

  if (comparison === 0) {
    return { decision: 'unchanged', comparison };
  }
  const tightens = input.direction === 'long' ? comparison > 0 : comparison < 0;
  return { decision: tightens ? 'tightened' : 'rejected_would_loosen', comparison };
}

// ------------------------------------------------------------------ 方向矩阵

/** 品种类型（现货 / USDT 永续）。 */
export type ProtectionProduct = 'spot' | 'perp';

/**
 * 方向判定的四个结论。
 *
 * - `ok`：候选触发价落在正确一侧；
 * - `wrong_side`：候选触发价落在错误一侧（不写库、保留原行）；
 * - `short_not_supported`：现货不支持做空；
 * - `instrument_incomplete`：品种类型不可从既有事实核实（不得默认按现货处理）。
 */
export type ProtectionDirectionDecision =
  | 'ok'
  | 'wrong_side'
  | 'short_not_supported'
  | 'instrument_incomplete';

export interface ProtectionDirectionOutcome {
  readonly decision: ProtectionDirectionDecision;
  readonly product: ProtectionProduct | 'unknown';
  readonly direction: 'long' | 'short';
  readonly kind: ProtectionKind;
  /** 领域原因码（既有码，不新增）；`ok` / `wrong_side` 为 null。 */
  readonly reason_code: 'short_not_supported' | 'instrument_incomplete' | null;
}

/**
 * 方向矩阵（契约 §1.3）：触发价必须在成交价的哪一侧由
 * **品种类型（现货 / USDT 永续）× 持仓方向（long / short）** 决定，
 * 不得由调用方自由指定。
 *
 * | 品种 | 持仓 | `stop_loss` | `take_profit` |
 * | --- | --- | --- | --- |
 * | 现货 | long | 成交价下方 | 成交价上方 |
 * | 现货 | short | 不支持（`short_not_supported`） | — |
 * | 永续 | long | 成交价下方 | 成交价上方 |
 * | 永续 | short | 成交价上方 | 成交价下方 |
 *
 * `trailing_stop` 不在本矩阵内：它的「正确一侧」由 {@link evaluateTightening}
 * 按最新成交价判定，本函数对它不做约束。
 */
export function resolveProtectionDirection(input: {
  readonly instId: string;
  readonly direction: 'long' | 'short';
  readonly kind: ProtectionKind;
  /** 成交价（参考价）。 */
  readonly reference_price: string;
  readonly candidate_trigger_price: string;
}): ProtectionDirectionOutcome {
  const instrument = parseInstrument(input.instId);
  if (instrument === null) {
    // 品种类型不可核实 → 不发单、不建保护；**不得**默认按现货处理。
    return {
      decision: 'instrument_incomplete',
      product: 'unknown',
      direction: input.direction,
      kind: input.kind,
      reason_code: 'instrument_incomplete',
    };
  }
  const product = instrument.product;
  if (product === 'spot' && input.direction === 'short') {
    return {
      decision: 'short_not_supported',
      product,
      direction: input.direction,
      kind: input.kind,
      reason_code: 'short_not_supported',
    };
  }
  if (input.kind === 'trailing_stop') {
    return {
      decision: 'ok',
      product,
      direction: input.direction,
      kind: input.kind,
      reason_code: null,
    };
  }
  const reference = Decimal.parse(input.reference_price);
  const candidate = Decimal.parse(input.candidate_trigger_price);
  const below = candidate.compare(reference) < 0;
  const above = candidate.compare(reference) > 0;
  const ok =
    input.direction === 'long'
      ? input.kind === 'stop_loss'
        ? below
        : above
      : input.kind === 'stop_loss'
        ? above
        : below;
  return {
    decision: ok ? 'ok' : 'wrong_side',
    product,
    direction: input.direction,
    kind: input.kind,
    reason_code: null,
  };
}

// -------------------------------------------------------------- 证据读取源

const ORDER_COLUMNS =
  'mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at';
const FILL_COLUMNS =
  'mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at';
const PROTECTION_COLUMNS =
  'mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at';

/**
 * 保护证据的读取口径。
 *
 * 保护管理器与对账模块**必须**用同一个来源读证据：两者算出的开仓轮次 `epoch`
 * 一旦不同，`protection_id` 就会不同，对账就会「找不到」保护管理器刚写的保护行。
 * 因此本接口只提供**无条数上限**的读取实现（仓储层的 `list*` 有 1000 行硬上限，
 * 成交多了会截断旧记录，导致轮次算错）。
 */
export interface ProtectionEvidenceSource {
  listOrders(scope: TradeScope): readonly OrderRow[];
  listFills(scope: TradeScope): readonly FillRow[];
  listProtections(scope: TradeScope): readonly ProtectionRow[];
}

/**
 * 基于**已打开的本机状态库** SQL 端口的证据读取源。
 *
 * 契约 §1 规定 `src/trade` 是纯 TypeScript、不得 import 存储层，因此这里用
 * 结构端口（`TradeSqlPort`）描述该库，由主进程把已打开库的 SQL 能力注入进来。
 */
export function createSqlProtectionEvidence(port: TradeSqlPort): ProtectionEvidenceSource {
  return {
    listOrders(scope: TradeScope): readonly OrderRow[] {
      return port.all<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM orders WHERE mode = ? AND account_id = ? ORDER BY created_at ASC, client_order_id ASC`,
        [scope.mode, scope.account_id],
      );
    },
    listFills(scope: TradeScope): readonly FillRow[] {
      return port.all<FillRow>(
        `SELECT ${FILL_COLUMNS} FROM fills WHERE mode = ? AND account_id = ? ORDER BY filled_at ASC, fill_id ASC`,
        [scope.mode, scope.account_id],
      );
    },
    listProtections(scope: TradeScope): readonly ProtectionRow[] {
      return port.all<ProtectionRow>(
        `SELECT ${PROTECTION_COLUMNS} FROM protections WHERE mode = ? AND account_id = ? ORDER BY protection_id ASC`,
        [scope.mode, scope.account_id],
      );
    },
  };
}

// ------------------------------------------------------------------ 审计上下文

/**
 * 保护写入的**必填**审计上下文（#209 契约 §3.1 / §5.1）。
 *
 * - `actor`：操作者。**由调用方显式给出**，管理器不推断（策略 A 回放给
 *   `'strategy_a'`，策略 B 回放给 `'strategy_b'`；`'system'` / `'user'` 本票无调用点）。
 * - `request_id` / `intent_id`：至少给一个。真实请求标识优先（`'request'`）；
 *   缺失时按 G6 用**已建立且可回查**的客户端意图标识兜底（`'intent_fallback'`）。
 *
 * 两个标识都缺或都为空白 → `trade_invalid_argument { field: 'request_id' }`，
 * 且失败**先于任何仓储写**（fail closed）。
 */
export interface ProtectionAuditContext {
  readonly actor: 'user' | 'system' | 'strategy_a' | 'strategy_b';
  /** 真实请求标识；与 `intent_id` 至少给一个。 */
  readonly request_id?: string;
  /** G6 兜底：真实请求标识缺失时，用已建立且可回查的客户端意图标识。 */
  readonly intent_id?: string;
}

/** 保护写入的四种操作（`payload.operation` 取值）。 */
export type ProtectionAuditOperation = 'ensure' | 'tighten' | 'transition' | 'retire';

/**
 * 标识来源（`payload.request_id_kind` 取值）。
 *
 * 取值集合与 `audit-event-rules.ts` 的白名单一致：`'request'`（真实请求标识）
 * / `'intent_fallback'`（意图标识兜底）。
 */
export type ProtectionRequestIdKind = 'request' | 'intent_fallback';

/** 归一后的审计要素（内部用）。 */
interface ResolvedProtectionAudit {
  readonly actor: 'user' | 'system' | 'strategy_a' | 'strategy_b';
  readonly request_id: string;
  readonly request_id_kind: ProtectionRequestIdKind;
}

function invalidProtectionAudit(message: string): TradeError {
  // 错误类型与字段名按契约 §5.1 / §6 冻结：参数层码，`{ field: 'request_id' }`。
  return new TradeError('trade_invalid_argument', message, { field: 'request_id' });
}

/**
 * 归一审计上下文（纯函数）。
 *
 * - 上下文缺失 / 非对象 / 两个标识都缺或都为空白 / `actor` 非法 →
 *   `trade_invalid_argument { field: 'request_id' }`；
 * - 两者都给 → 取 `request_id`，`request_id_kind='request'`；
 * - 只给 `request_id` → `'request'`；只给 `intent_id` → `'intent_fallback'`。
 *
 * 不得臆造标识，也不得用实体标识（`protection_id` / `position_id` /
 * `client_order_id`）顶替——那由调用方负责，本函数只做校验与归一。
 */
export function resolveProtectionAudit(
  context: ProtectionAuditContext | null | undefined,
): ResolvedProtectionAudit {
  if (context === null || context === undefined || typeof context !== 'object') {
    throw invalidProtectionAudit('保护写入缺少审计上下文');
  }
  const requestId = typeof context.request_id === 'string' ? context.request_id.trim() : '';
  const intentId = typeof context.intent_id === 'string' ? context.intent_id.trim() : '';
  if (requestId === '' && intentId === '') {
    throw invalidProtectionAudit('保护写入缺少可回查的请求标识');
  }
  const actor = context.actor;
  if (actor !== 'user' && actor !== 'system' && actor !== 'strategy_a' && actor !== 'strategy_b') {
    throw invalidProtectionAudit('保护写入的审计操作者非法');
  }
  return requestId !== ''
    ? { actor, request_id: requestId, request_id_kind: 'request' }
    : { actor, request_id: intentId, request_id_kind: 'intent_fallback' };
}

/**
 * 解析该持仓所属的**已建立且可回查**客户端意图标识（G6 兜底来源）。
 *
 * 取该持仓**开仓订单**的 `intent_id`：`orders.intent_id` 是指向
 * `order_intents (mode, account_id, client_intent_id)` 的外键，建单与建意图同事务，
 * 因此该标识必然已建立且可回查（可经 `orders` / `order_intents` 回查）。
 *
 * 找不到开仓订单时返回 `null`：**调用方不得臆造标识**，也不得用 `protection_id` /
 * `position_id` / `client_order_id` 顶替（契约 §3.1 / §5.2）。
 */
export function protectionIntentId(
  repository: TradeRepository,
  scope: TradeScope,
  position_id: string,
): string | null {
  const position = repository.getPosition(scope, position_id);
  if (position === undefined) {
    return null;
  }
  const entrySide =
    position.direction === 'long' ? 'buy' : position.direction === 'short' ? 'sell' : null;
  const orders = repository
    .listAllOrders(scope)
    .filter(order => order.instId === position.instId);
  const opening =
    entrySide === null ? orders[0] : orders.find(order => order.side === entrySide);
  return opening === undefined ? null : opening.intent_id;
}

/** 保护行的业务字段快照（`before_state` / `after_state`）。 */
function protectionStateSnapshot(row: ProtectionRow): string {
  return JSON.stringify({
    state: row.state,
    trigger_price: row.trigger_price,
    quantity: row.quantity,
    kind: row.kind,
    position_id: row.position_id,
  });
}

/**
 * 业务字段是否真的变了。
 *
 * 只比较五个业务字段（`state` / `trigger_price` / `quantity` / `kind` /
 * `position_id`）；**仅 `updated_at` 变化不算变更**，因此重复 `ensure`（字段未变）
 * 不产生重复事件（契约 §3.3 的幂等性质）。
 */
function protectionBusinessFieldsChanged(
  before: ProtectionRow | null,
  after: ProtectionRow,
): boolean {
  if (before === null) {
    return true;
  }
  return (
    before.state !== after.state ||
    before.trigger_price !== after.trigger_price ||
    before.quantity !== after.quantity ||
    before.kind !== after.kind ||
    before.position_id !== after.position_id
  );
}

/** `protection.update` 事件（写入口唯一：`TradeRepository.appendAuditEvent`）。 */
function buildProtectionUpdateAuditEvent(input: {
  readonly operation: ProtectionAuditOperation;
  readonly protection_id: string;
  readonly seq: string;
  readonly occurred_at: string;
  readonly audit: ResolvedProtectionAudit;
  readonly before: ProtectionRow | null;
  readonly after: ProtectionRow;
}): Omit<AuditEventRow, keyof TradeScope> {
  return {
    event_id: `protection.update:${input.protection_id}:${input.seq}`,
    occurred_at: input.occurred_at,
    actor: input.audit.actor,
    action: 'protection.update',
    entity_type: 'protection',
    entity_id: input.protection_id,
    request_id: input.audit.request_id,
    before_state: input.before === null ? null : protectionStateSnapshot(input.before),
    after_state: protectionStateSnapshot(input.after),
    reason_code: null,
    payload: JSON.stringify({
      operation: input.operation,
      request_id_kind: input.audit.request_id_kind,
      kind: input.after.kind,
      position_id: input.after.position_id,
      applied: true,
    }),
  };
}

// ------------------------------------------------------------------ 保护管理

export interface ProtectionEnsureRequest {
  readonly scope: TradeScope;
  readonly position: PositionRow;
  readonly kind: ProtectionKind;
  /** 新建时的触发价；已存在的保护**不会**被改触发价（那是 `tighten` 的职责）。 */
  readonly trigger_price: string;
  readonly now: string;
  /** 必填审计上下文（操作者 + 关联请求标识）。 */
  readonly audit: ProtectionAuditContext;
}

export interface ProtectionEnsureOutcome {
  readonly protection_id: string;
  readonly epoch: number;
  readonly kind: ProtectionKind;
  readonly state: ProtectionState;
  readonly quantity: string;
  readonly trigger_price: string;
  readonly confirmation_source: ProtectionConfirmationSource;
  readonly coverage: ProtectionCoverage;
  /** 本次调用是否新建了行。 */
  readonly created: boolean;
  readonly reason_code: ProtectionReasonCode | null;
  /** 方向矩阵判定结论（`ok` 表示候选触发价落在正确一侧）。 */
  readonly direction_decision: ProtectionDirectionDecision;
  /** 方向判定的领域原因码（既有码）；`wrong_side` / `ok` 为 null。 */
  readonly direction_reason_code: 'short_not_supported' | 'instrument_incomplete' | null;
}

export interface ProtectionTransitionRequest {
  readonly scope: TradeScope;
  readonly protection_id: string;
  readonly to: ProtectionState;
  readonly now: string;
  /** 必填审计上下文（操作者 + 关联请求标识）。 */
  readonly audit: ProtectionAuditContext;
}

export interface ProtectionRetireRequest {
  readonly scope: TradeScope;
  readonly position_id: string;
  readonly kind: ProtectionKind;
  /** 风险退出用 `triggered`；普通全平/撤单用 `canceled`。 */
  readonly to: 'triggered' | 'canceled';
  readonly now: string;
  /** 必填审计上下文（操作者 + 关联请求标识）。 */
  readonly audit: ProtectionAuditContext;
}

export interface ProtectionRetireOutcome {
  readonly applied: boolean;
  readonly protection_id: string | null;
  readonly previous_state: ProtectionState | null;
  readonly state: ProtectionState | null;
}

/**
 * 本地沙盘语义下的保护单管理。
 *
 * 只做三件事：按已对清成交量建/更新保护（幂等）、只收紧地移动触发价、
 * 推进 `pending/active → failed/canceled`。**不发任何订单**（没有 `submitOrder` /
 * `cancelOrder` 调用点），不读环境变量，不联网。
 */
export class ProtectionManager {
  private readonly repository: TradeRepository;
  private readonly evidence: ProtectionEvidenceSource;

  constructor(repository: TradeRepository, evidence: ProtectionEvidenceSource) {
    this.repository = repository;
    this.evidence = evidence;
  }

  /** 某持仓某类保护的覆盖评估（只读）。 */
  assess(
    scope: TradeScope,
    position: PositionRow,
    kind: ProtectionKind,
  ): ProtectionAssessment {
    this.repository.assertScope(scope);
    const evidence = this.readEvidence(scope, position);
    const replay = replayFills(evidence.fills);
    const reconciled = replayFills(reconcileFills(evidence.fills, evidence.orders).reconciled);
    return assessProtection({
      identity: {
        mode: scope.mode,
        account_id: scope.account_id,
        position_id: position.position_id,
        kind,
        epoch: replay.epoch,
      },
      filled_quantity: Decimal.parse(reconciled.open_quantity),
      protections: evidence.protections,
    });
  }

  /**
   * 按**已对清成交量**建立保护；同一确定性键下只有一行。
   *
   * - 没有已对清成交 → 不写库，返回 `state = 'none'`；
   * - 已有终态行（`triggered` / `failed` / `canceled`）→ 原样返回，不复活；
   * - 方向矩阵不满足（候选触发价落在错误一侧 / 品种不可核实 / 现货做空）→
   *   **不写库**，原保护行逐字段保持不变；
   * - 否则数量对齐到已对清成交量，数量等于成交量时 `pending → active`。
   *
   * 保护数量**永远不会超过**已对清成交量，因此不存在「放大保护量」；
   * 减仓后数量同步下调。
   *
   * `confirmation_source` 由**模式**决定（沙盘 `sandbox_sim` / 虚拟盘 `demo_sim`），
   * 调用方不能指定，也永远拿不到 `exchange`。
   */
  ensure(request: ProtectionEnsureRequest): ProtectionEnsureOutcome {
    const { scope, position, kind } = request;
    // 审计要素先于**任何**仓储调用校验（fail closed，契约 §6）。
    const audit = resolveProtectionAudit(request.audit);
    this.repository.assertScope(scope);
    assertScope({ mode: position.mode as TradeScope['mode'], account_id: position.account_id }, scope);
    const confirmationSource = localConfirmationSourceForMode(scope.mode);
    if (confirmationSource === null) {
      // 实盘没有本地模拟语义：不得把实盘保护标成沙盘 / 虚拟盘来源，直接拒绝写。
      throw new TradeError('trade_mode_not_executable', '该模式没有本地模拟保护语义，拒绝写入', {
        mode: scope.mode,
      });
    }
    const evidence = this.readEvidence(scope, position);
    const replay = replayFills(evidence.fills);
    const reconciledReplay = replayFills(reconcileFills(evidence.fills, evidence.orders).reconciled);
    const filled = Decimal.parse(reconciledReplay.open_quantity);
    const identity: ProtectionIdentity = {
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: position.position_id,
      kind,
      epoch: replay.epoch,
    };
    const protectionId = computeProtectionId(identity);
    const existing = evidence.protections.find(row => row.protection_id === protectionId);

    if (!filled.isPositive()) {
      const coverage = computeCoverage(filled, Decimal.ZERO);
      const fallbackTrigger =
        existing === undefined
          ? Decimal.parse(request.trigger_price).toString()
          : existing.trigger_price;
      return {
        protection_id: protectionId,
        epoch: replay.epoch,
        kind,
        state: existing === undefined ? 'none' : (existing.state as ProtectionState),
        quantity: existing === undefined ? Decimal.ZERO.toString() : existing.quantity,
        trigger_price: fallbackTrigger,
        confirmation_source: confirmationSource,
        coverage,
        created: false,
        reason_code: null,
        direction_decision: 'ok',
        direction_reason_code: null,
      };
    }

    const coveredOf = (row: ProtectionRow | undefined): Decimal =>
      row !== undefined && PROTECTION_COVERING_STATES.includes(row.state as ProtectionState)
        ? Decimal.parse(row.quantity)
        : Decimal.ZERO;

    if (existing !== undefined && isTerminalProtectionState(existing.state as ProtectionState)) {
      const coverage = computeCoverage(filled, Decimal.ZERO);
      return {
        protection_id: protectionId,
        epoch: replay.epoch,
        kind,
        state: existing.state as ProtectionState,
        quantity: existing.quantity,
        trigger_price: existing.trigger_price,
        confirmation_source: confirmationSource,
        coverage,
        created: false,
        reason_code: Decimal.parse(coverage.uncovered_quantity).isPositive()
          ? 'protection_unconfirmed'
          : null,
        direction_decision: 'ok',
        direction_reason_code: null,
      };
    }

    // ---- 方向矩阵（契约 §1.3）：候选触发价必须在正确一侧，否则不写库、保留原行 ----
    const positionDirection =
      position.direction === 'long' ? 'long' : position.direction === 'short' ? 'short' : null;
    const referencePrice = reconciledReplay.last_fill_price;
    const directionOutcome =
      positionDirection === null || referencePrice === null
        ? ({
            decision: 'instrument_incomplete',
            product: 'unknown',
            direction: positionDirection ?? 'long',
            kind,
            reason_code: 'instrument_incomplete',
          } as const)
        : resolveProtectionDirection({
            instId: position.instId,
            direction: positionDirection,
            kind,
            reference_price: referencePrice,
            candidate_trigger_price: request.trigger_price,
          });

    if (directionOutcome.decision !== 'ok') {
      const coverage = computeCoverage(filled, coveredOf(existing));
      return {
        protection_id: protectionId,
        epoch: replay.epoch,
        kind,
        state: existing === undefined ? 'none' : (existing.state as ProtectionState),
        quantity: existing === undefined ? Decimal.ZERO.toString() : existing.quantity,
        trigger_price:
          existing === undefined
            ? Decimal.parse(request.trigger_price).toString()
            : existing.trigger_price,
        confirmation_source: confirmationSource,
        coverage,
        created: false,
        reason_code: Decimal.parse(coverage.uncovered_quantity).isPositive()
          ? 'protection_unconfirmed'
          : null,
        direction_decision: directionOutcome.decision,
        direction_reason_code: directionOutcome.reason_code,
      };
    }

    const triggerPrice =
      existing === undefined
        ? Decimal.parse(request.trigger_price).toString()
        : existing.trigger_price;
    const fromState: ProtectionState = existing === undefined ? 'none' : (existing.state as ProtectionState);
    const coveredQuantity = filled;
    const state: ProtectionState = 'active';
    if (fromState !== state) {
      // `none → pending → active` 逐跳推进，状态机在写库前就被校验。
      assertProtectionTransition(fromState, 'pending');
      assertProtectionTransition('pending', state);
    }

    const row: ProtectionRow = {
      mode: scope.mode,
      account_id: scope.account_id,
      protection_id: protectionId,
      position_id: position.position_id,
      kind,
      state,
      quantity: coveredQuantity.toString(),
      trigger_price: triggerPrice,
      confirmation_source: confirmationSource,
      exchange_order_id: null,
      reason_code: null,
      created_at: existing === undefined ? request.now : existing.created_at,
      updated_at: request.now,
    };
    this.writeProtectionWithAudit({
      scope,
      operation: 'ensure',
      audit,
      occurred_at: request.now,
      before: existing ?? null,
      after: row,
      write: () => {
        this.repository.upsertProtection(scope, row);
      },
    });

    const coverage = computeCoverage(filled, coveredQuantity);
    return {
      protection_id: protectionId,
      epoch: replay.epoch,
      kind,
      state,
      quantity: row.quantity,
      trigger_price: row.trigger_price,
      confirmation_source: confirmationSource,
      coverage,
      created: existing === undefined,
      reason_code: null,
      direction_decision: 'ok',
      direction_reason_code: null,
    };
  }

  /**
   * 只收紧地移动触发价。
   *
   * 候选被拒（放宽、跨到反侧、相等 no-op）时**不写库**，原保护保持不动；
   * `trigger_price` 返回的始终是生效值。
   */
  tighten(request: ProtectionTightenRequest): ProtectionTightenOutcome {
    const { scope } = request;
    // 审计要素先于**任何**仓储调用校验（fail closed，契约 §6）。
    const audit = resolveProtectionAudit(request.audit);
    this.repository.assertScope(scope);
    const position = this.repository.getPosition(scope, request.position_id);
    if (position === undefined) {
      return {
        decision: 'not_found',
        applied: false,
        protection_id: null,
        previous_trigger_price: null,
        trigger_price: null,
        detail: { missing_position: 1 },
      };
    }
    const evidence = this.readEvidence(scope, position);
    const epoch = replayFills(evidence.fills).epoch;
    const protectionId = computeProtectionId({
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: request.position_id,
      kind: request.kind,
      epoch,
    });
    const existing = evidence.protections.find(row => row.protection_id === protectionId);
    if (existing === undefined) {
      return {
        decision: 'not_found',
        applied: false,
        protection_id: protectionId,
        previous_trigger_price: null,
        trigger_price: null,
        detail: { missing_protection: 1 },
      };
    }

    const evaluated = evaluateTightening({
      kind: request.kind,
      direction: request.direction,
      previous_trigger_price: existing.trigger_price,
      candidate_trigger_price: request.candidate_trigger_price,
      ...(request.last_fill_price === undefined
        ? {}
        : { last_fill_price: request.last_fill_price }),
    });

    if (evaluated.decision !== 'tightened') {
      return {
        decision: evaluated.decision,
        applied: false,
        protection_id: protectionId,
        previous_trigger_price: existing.trigger_price,
        trigger_price: existing.trigger_price,
        detail: { comparison: evaluated.comparison },
      };
    }

    const updated: ProtectionRow = {
      ...existing,
      trigger_price: Decimal.parse(request.candidate_trigger_price).toString(),
      updated_at: request.now,
    };
    this.writeProtectionWithAudit({
      scope,
      operation: 'tighten',
      audit,
      occurred_at: request.now,
      before: existing,
      after: updated,
      write: () => {
        this.repository.upsertProtection(scope, updated);
      },
    });
    return {
      decision: 'tightened',
      applied: true,
      protection_id: protectionId,
      previous_trigger_price: existing.trigger_price,
      trigger_price: updated.trigger_price,
      detail: { comparison: evaluated.comparison },
    };
  }

  /** 推进保护状态（`pending/active → failed/canceled` 等）。 */
  transition(request: ProtectionTransitionRequest): ProtectionRow {
    const { scope } = request;
    // 审计要素先于**任何**仓储调用校验（fail closed，契约 §6）。
    const audit = resolveProtectionAudit(request.audit);
    this.repository.assertScope(scope);
    const existing = this.repository.getProtection(scope, request.protection_id);
    if (existing === undefined) {
      throw new TradeError('trade_entity_not_found', '保护单不存在', {
        protection_id_length: request.protection_id.length,
      });
    }
    assertProtectionTransition(existing.state as ProtectionState, request.to);
    const updated: ProtectionRow = { ...existing, state: request.to, updated_at: request.now };
    this.writeProtectionWithAudit({
      scope,
      operation: 'transition',
      audit,
      occurred_at: request.now,
      before: existing,
      after: updated,
      write: () => {
        this.repository.upsertProtection(scope, updated);
      },
    });
    return updated;
  }

  /**
   * 全平/风险退出后收尾：把当前轮次的止损保护置为 `triggered` 或 `canceled`，
   * 并把覆盖数量归零。
   *
   * 不这样做会留下「保护数量 > 持仓数量（0）」的残行，恢复对账会按规则 3
   * 判成 `unknown_state_reconcile_required`。已处于终态的保护行原样保留。
   */
  retire(request: ProtectionRetireRequest): ProtectionRetireOutcome {
    const { scope } = request;
    // 审计要素先于**任何**仓储调用校验（fail closed，契约 §6）。
    const audit = resolveProtectionAudit(request.audit);
    this.repository.assertScope(scope);
    const position = this.repository.getPosition(scope, request.position_id);
    if (position === undefined) {
      return {
        applied: false,
        protection_id: null,
        previous_state: null,
        state: null,
      };
    }
    const evidence = this.readEvidence(scope, position);
    const epoch = replayFills(evidence.fills).epoch;
    const protectionId = computeProtectionId({
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: request.position_id,
      kind: request.kind,
      epoch,
    });
    const existing = evidence.protections.find(row => row.protection_id === protectionId);
    if (existing === undefined) {
      return {
        applied: false,
        protection_id: protectionId,
        previous_state: null,
        state: null,
      };
    }
    const previousState = existing.state as ProtectionState;
    if (isTerminalProtectionState(previousState)) {
      return {
        applied: false,
        protection_id: protectionId,
        previous_state: previousState,
        state: previousState,
      };
    }
    let targetState: 'triggered' | 'canceled' = request.to;
    try {
      assertProtectionTransition(previousState, targetState);
    } catch {
      if (targetState === 'triggered') {
        // `pending → triggered` 不是合法迁移；风险退出已让仓位归零，
        // 这笔尚未确认的保护只能按 `canceled` 收尾。
        targetState = 'canceled';
        try {
          assertProtectionTransition(previousState, targetState);
        } catch {
          return {
            applied: false,
            protection_id: protectionId,
            previous_state: previousState,
            state: previousState,
          };
        }
      } else {
        return {
          applied: false,
          protection_id: protectionId,
          previous_state: previousState,
          state: previousState,
        };
      }
    }
    const updated: ProtectionRow = {
      ...existing,
      state: targetState,
      quantity: Decimal.ZERO.toString(),
      updated_at: request.now,
    };
    this.writeProtectionWithAudit({
      scope,
      operation: 'retire',
      audit,
      occurred_at: request.now,
      before: existing,
      after: updated,
      write: () => {
        this.repository.upsertProtection(scope, updated);
      },
    });
    return {
      applied: true,
      protection_id: protectionId,
      previous_state: previousState,
      state: targetState,
    };
  }

  /**
   * 保护行写入 + 审计事件（**同一事务**，契约 §3.5）。
   *
   * - 已在事务内 → 不开嵌套事务（嵌套会被驱动拒绝），直接在当前事务内写；
   * - 不在事务内 → `repository.writeTransaction(...)` 包裹「写保护行 + 写审计」。
   *
   * 只有**实际发生业务字段变更**才写事件（`updated_at` 变化不算），因此
   * 「未写入结论」（拒绝 / not_found / unchanged / 已有终态行 / 非法迁移）
   * 一律 0 事件，幂等由此保证。
   */
  private writeProtectionWithAudit(input: {
    readonly scope: TradeScope;
    readonly operation: ProtectionAuditOperation;
    readonly audit: ResolvedProtectionAudit;
    readonly occurred_at: string;
    readonly before: ProtectionRow | null;
    readonly after: ProtectionRow;
    readonly write: () => void;
  }): void {
    const body = (): void => {
      input.write();
      if (!protectionBusinessFieldsChanged(input.before, input.after)) {
        return;
      }
      this.repository.appendAuditEvent(
        input.scope,
        buildProtectionUpdateAuditEvent({
          operation: input.operation,
          protection_id: input.after.protection_id,
          seq: this.nextAuditSeq(input.scope),
          occurred_at: input.occurred_at,
          audit: input.audit,
          before: input.before,
          after: input.after,
        }),
      );
    };
    if (this.repository.inTransaction()) {
      body();
      return;
    }
    this.repository.writeTransaction(body);
  }

  /**
   * 下一个审计事件序号：该作用域内审计事件的 `max(rowid) + 1`（**在写事务内读取**）。
   *
   * 取数源是仓储层的只读方法 `maxAuditEventRowId`：**不受任何列表分页上限影响**，
   * 且与契约 §3.4 的口径逐字一致（不能用「作用域内条数 + 1」替代——条数会被分页上限
   * 截断导致序号停滞，也会因 `rowid` 跨作用域有间隙而不等价）。
   */
  private nextAuditSeq(scope: TradeScope): string {
    return String(this.repository.maxAuditEventRowId(scope) + 1);
  }

  private readEvidence(
    scope: TradeScope,
    position: PositionRow,
  ): {
    readonly orders: readonly OrderEvidence[];
    readonly fills: readonly FillEvidence[];
    readonly protections: readonly ProtectionRow[];
  } {
    const orders = this.evidence.listOrders(scope);
    const fills = this.evidence.listFills(scope).filter(fill => fill.instId === position.instId);
    const protections = this.evidence
      .listProtections(scope)
      .filter(row => row.position_id === position.position_id);
    return { orders, fills, protections };
  }
}

function isTerminalProtectionState(state: ProtectionState): boolean {
  return state === 'triggered' || state === 'failed' || state === 'canceled';
}
