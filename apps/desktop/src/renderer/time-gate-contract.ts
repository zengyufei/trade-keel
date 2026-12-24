/**
 * 时间禁入面板的本地最小契约与文案映射（#188 / REQ-T2-05 · 切片 B）。
 *
 * 纪律（实现契约 §1、设计契约 §1 / §2 / §3 / §4）：
 * - 只消费快照下发的 8 个字段；界面不重算窗口、时区偏移、周末锁定、倒计时、相对时间。
 * - 界面只产生两种对外时间表达：`unlock_at_beijing` 原串 + 「北京时间 UTC+08:00」，
 *   `observed_at` UTC 原串 + 「UTC」。
 * - 写通道的请求 / 返回形状直接消费切片 A 冻结的跨进程类型
 *   （`src/main/time-gate-ipc-contract.ts`，纯类型模块、不含 electron / node 依赖）：
 *   切片 A 已合入 main，renderer 不再自带一份重复声明，避免两处定义漂移；
 *   这里也不出现任何 IPC 通道字面量。
 * - 未知字段值（原因、时钟来源、领域码）一律原样显示或按「状态不可用」处理，不翻译、不丢弃。
 */

import type {
  TradeTimeGateSetRequest,
  TradeTimeGateSetResult,
} from '../main/time-gate-ipc-contract';

/** 快照里的时间禁入只读视图（8 字段；字段名与后端下发一致）。 */
export interface TimeGateSnapshot {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly reason: string;
  readonly unlock_at_beijing: string | null;
  readonly clock_status: string;
  readonly clock_source: string | null;
  readonly observed_at: string | null;
  readonly domain_code: string | null;
}

/** 关闭时间禁入的请求载荷（切片 A 冻结的写通道白名单）。 */
export type TimeGateSetRequest = TradeTimeGateSetRequest;

/** 关闭时间禁入的返回（切片 A 冻结的 `TradeTimeGateSetResult`）。 */
export type TimeGateSetResult = TradeTimeGateSetResult;

/** 面板加载态。 */
export type TimeGateLoadState = 'loading' | 'ready' | 'error';

/** 面板强调层级（对应左竖条颜色语义）。 */
export type TimeGateTone = 'blocked' | 'unknown' | 'open' | 'disabled';

/** 徽章的语义状态（复用 #57 的 `--state-*` 别名）。 */
export type TimeGateBadgeState = 'waiting' | 'rejected' | 'unmet';

/** 由快照派生出的面板状态（设计契约 §2 状态矩阵 + §3 字段映射）。 */
export interface TimeGateState {
  readonly tone: TimeGateTone;
  readonly headline: string;
  readonly headlineIcon: string;
  readonly badgeText: string;
  readonly badgeState: TimeGateBadgeState;
  readonly configBadgeText: string | null;
  /** 是否阻断新增风险（降级时按 fail closed 保留阻断）。 */
  readonly frozen: boolean;
  /** 是否处于降级（不可用 / 不可信 / 字段矛盾）。 */
  readonly degraded: boolean;
  readonly showUnlock: boolean;
  readonly unlockValue: string | null;
  readonly unlockMissingText: string | null;
  /** 快照完全没有该字段时，时钟行整体不渲染（不假装知道时钟状态）。 */
  readonly showClock: boolean;
  readonly clockTrusted: boolean;
  readonly clockSourceText: string;
  /** 时钟行的补充注解（仅「已关闭 + 时钟不可信」时给出「不适用」说明）。 */
  readonly clockNote: string | null;
  readonly observedAt: string | null;
  readonly domainCode: string | null;
  readonly domainGroupText: string | null;
  readonly noticeText: string;
  readonly reasonLabel: string;
}

/* -------------------------------------------------------------------------- */
/* 固定文案                                                                    */
/* -------------------------------------------------------------------------- */

/** 边界说明（恒显）：禁入只阻断新增风险，减仓 / 平仓 / 撤单不受影响。 */
export const TIME_GATE_NOTICE_BOUNDARY = '禁入只阻断新增风险；减仓 / 平仓 / 撤单不受影响。';

/** 新增风险入口被禁用时的固定说明（禁用原因用 aria-describedby 指向同一句）。 */
export const TIME_GATE_RISK_ENTRY_BLOCKED_NOTE =
  '时间禁入中，暂不可新增风险（减仓 / 平仓 / 撤单不受影响）';

/** 已关闭态的说明（不渲染关闭按钮，改为这一行）。 */
export const TIME_GATE_DISABLED_NOTE =
  '时间禁入已关闭（显式配置）。重新启用由后端配置流程处理，不在本票范围。';

/** 减仓 / 平仓入口的旁注（时间禁入不禁用这些入口）。 */
export const TIME_GATE_REDUCE_NOTE = '减仓 / 平仓不受时间禁入影响。';

/** 撤单入口的旁注（时间禁入不禁用撤单）。 */
export const TIME_GATE_CANCEL_NOTE = '撤单不受时间禁入影响。';

/** 提交成功后的固定句：界面不本地改写 enabled，快照是唯一权威。 */
export const TIME_GATE_AUDIT_CLOSED_NOTE = '时间禁入已关闭，等待下一次快照更新状态。';

/** 提交成功后的权威性提示。 */
export const TIME_GATE_AUDIT_SERVER_AUTHORITY = '状态以服务端为准，下一次快照后刷新。';

/** 提交成功后关闭入口的旁注。 */
export const TIME_GATE_SUBMITTED_NOTE =
  '已提交关闭，等待下一次快照更新状态；快照未更新前不可再次变更配置。';

/** 失败时的状态声明（不得乐观更新）。 */
export const TIME_GATE_STILL_ENABLED_NOTE = '时间禁入仍为启用状态。';

/** 二次确认的三条影响说明（设计契约 §5.2，必显）。 */
export const TIME_GATE_EFFECTS: readonly string[] = [
  '关闭后时间禁入不再阻止新增风险，直到显式重新启用；这是持久配置，不是本次会话开关。',
  '关闭不改变其他风险约束：额度、预算、白名单、停机、策略规则仍照常生效，本操作不提供绕过它们的入口。',
  '关闭不阻止减仓 / 平仓 / 撤单，也不影响已有持仓的保护与退出。',
];

/** 二次确认的审计说明。 */
export const TIME_GATE_AUDIT_NOTE =
  '本次变更会写入一条 config.change 审计（操作人、时间、请求 ID、前后状态）。';

/** 失败错误码 → 固定中文（设计契约 §5.4；只显示稳定码，不泄露内部细节）。 */
export const TIME_GATE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  ipc_forbidden: '当前模式或账户不允许此操作，操作未提交',
  ipc_bad_args: '请求参数不合法，操作未提交',
  ipc_internal: '内部错误，操作未提交',
  trade_invalid_argument: '参数不合法，操作未提交',
  trade_duplicate_id: '相同请求 ID 的结果不一致，操作未提交',
  trade_scope_violation: '与当前会话的命名空间不一致，操作未提交',
};

/** 未知错误码：显示原码 + 「操作未提交」。 */
export function describeTimeGateError(code: string): string {
  const known = TIME_GATE_ERROR_MESSAGES[code];
  return known ?? `${code}，操作未提交`;
}

/**
 * 从宿主错误里取稳定码。
 *
 * 两条来源都要认：
 * - 假桥 / 直接调用：错误对象带 `code` 字段；
 * - 真实 preload 链路：错误经 Electron 序列化后**只剩 message**，
 *   形如「ipc_bad_args: 调用参数不合法」，稳定码在冒号前缀上。
 *
 * 未知码（形如 `trade_xxx`）按原文照显；无法判定时回落到 `ipc_internal`。
 */
export function extractTimeGateErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') {
      const separator = message.indexOf(':');
      const head = (separator >= 0 ? message.slice(0, separator) : message).trim();
      if (/^(ipc|trade)_[a-z0-9_]+$/.test(head)) {
        return head;
      }
    }
  }
  return 'ipc_internal';
}

/* -------------------------------------------------------------------------- */
/* 字段映射                                                                    */
/* -------------------------------------------------------------------------- */

const REASON_LABEL: Readonly<Record<string, string>> = {
  open: '开放',
  daily_window: '每日禁入窗口内',
  weekend_lock: '周末锁定（北京时间）',
  clock_unavailable: '时钟不可信',
  disabled: '已关闭',
};

const CLOCK_SOURCE_LABEL: Readonly<Record<string, string>> = {
  synthetic_fixture: '固定样本时钟',
  host_synced: '宿主同步时钟',
};

const DOMAIN_GROUP: Readonly<Record<string, string>> = {
  time_window_blocked: '§9.2 领域码 · 时间/数据',
  unknown_state_reconcile_required: '§9.2 领域码 · 执行',
};

/** 原因短语（对话框摘要用，不含「时间禁入：」前缀）。 */
export function reasonLabel(reason: string): string {
  return REASON_LABEL[reason] ?? reason;
}

/** 时钟来源：登记来源带中文注解，未登记来源原样 + 「（未登记来源）」，缺失写「未提供」。 */
export function clockSourceText(source: string | null): string {
  if (source === null || source === '') {
    return '未提供';
  }
  const label = CLOCK_SOURCE_LABEL[source];
  return label === undefined ? `${source}（未登记来源）` : `${label}（${source}）`;
}

/** 领域码分组（未登记码不分组，原样显示）。 */
export function domainGroupText(code: string | null): string | null {
  if (code === null || code === '') {
    return null;
  }
  return DOMAIN_GROUP[code] ?? null;
}

/**
 * 解锁时间展示：原串去掉尾部偏移标记后补「（北京时间 UTC+08:00）」。
 * 界面不换算时区、不加倒计时，只把后端给的偏移改写成统一的对外标注。
 */
export function formatUnlockDisplay(raw: string): string {
  const trimmed = raw.endsWith(' +08:00') ? raw.slice(0, raw.length - ' +08:00'.length) : raw;
  return `${trimmed}（北京时间 UTC+08:00）`;
}

/* -------------------------------------------------------------------------- */
/* 状态矩阵                                                                    */
/* -------------------------------------------------------------------------- */

function unknownState(
  headline: string,
  reason: string,
  noticeText: string,
  extras: Partial<TimeGateState> = {},
): TimeGateState {
  return {
    tone: 'unknown',
    headline,
    headlineIcon: '▲',
    badgeText: '▲ 状态不可用 · 按 fail closed 处理',
    badgeState: 'rejected',
    configBadgeText: null,
    frozen: true,
    degraded: true,
    showUnlock: false,
    unlockValue: null,
    unlockMissingText: null,
    showClock: true,
    clockTrusted: false,
    clockSourceText: '未提供',
    clockNote: null,
    observedAt: null,
    domainCode: null,
    domainGroupText: null,
    noticeText,
    reasonLabel: reason,
    ...extras,
  };
}

/**
 * 由快照派生面板状态（设计契约 §2 状态矩阵逐格实现）。
 *
 * 判定顺序：原因未登记 → 字段矛盾 → 时钟不可信 → 正常四态；
 * 降级一律 fail closed（保留阻断、不放行）。
 */
export function deriveTimeGateState(gate: TimeGateSnapshot | null | undefined): TimeGateState {
  if (gate === null || gate === undefined) {
    return unknownState(
      '时间禁入状态：不可用（快照未提供）',
      '不可用',
      '按 fail closed 处理：读不到时间禁入状态时不放行新增风险。',
      { showClock: false },
    );
  }

  const reason = gate.reason;
  const label = REASON_LABEL[reason];
  const clockTrusted = gate.clock_status !== 'unavailable';
  const sourceText = clockSourceText(gate.clock_source);
  const groupText = domainGroupText(gate.domain_code);

  // 原因未登记：原文照显，按「状态不可用」处理。
  if (label === undefined) {
    return unknownState(
      `时间禁入状态：不可用（原因未登记：${reason}）`,
      reason,
      '按 fail closed 处理：原因未登记，状态按不可用处理。',
      {
        configBadgeText: gate.enabled ? '配置：启用' : null,
        clockTrusted,
        clockSourceText: sourceText,
        observedAt: gate.observed_at,
        domainCode: gate.domain_code,
        domainGroupText: groupText,
      },
    );
  }

  // 字段矛盾：blocked 与 reason 冲突，不按任一侧解释。
  if (gate.blocked && (reason === 'open' || reason === 'disabled')) {
    return unknownState(
      '时间禁入状态：不可用（字段不一致）',
      label,
      '按 fail closed 处理：状态字段不一致（blocked 与 reason 冲突），按不可用处理，不按任一侧解释。',
      {
        clockTrusted,
        clockSourceText: sourceText,
        observedAt: gate.observed_at,
        domainCode: gate.domain_code,
        domainGroupText: groupText,
      },
    );
  }

  // 已关闭（enabled === false）一律按「已关闭」呈现：时钟不可信不构成例外
  // （设计契约 v1.5 §10.5 F-1 / A-18）。fail closed 呈现只适用于 enabled === true；
  // 这里只如实保留「时钟不可信」的事实与「不适用」注解，不判定窗口与解锁时间，
  // 也不显示解锁时间；新增风险入口只消费 blocked。
  if (!gate.enabled) {
    return {
      tone: 'disabled',
      headline: '时间禁入：已关闭',
      headlineIcon: '○',
      badgeText: '○ 已关闭（显式配置）',
      badgeState: 'unmet',
      configBadgeText: null,
      frozen: gate.blocked,
      degraded: false,
      showUnlock: false,
      unlockValue: null,
      unlockMissingText: null,
      showClock: true,
      clockTrusted,
      clockSourceText: sourceText,
      clockNote: clockTrusted
        ? null
        : '时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）',
      observedAt: gate.observed_at,
      domainCode: gate.domain_code,
      domainGroupText: groupText,
      noticeText: '关闭是持久配置，直到显式重新启用；它不代表窗口判定为开放。',
      reasonLabel: label,
    };
  }

  // 时钟不可信：一律按「状态未知 · fail closed」，不显示解锁时间。
  if (!clockTrusted) {
    return {
      tone: 'unknown',
      headline: '时间禁入：时钟不可信 · 按 fail closed 处理',
      headlineIcon: '▲',
      badgeText: '▲ 状态未知 · 暂不可新增风险',
      badgeState: 'rejected',
      configBadgeText: gate.enabled ? '配置：启用' : null,
      frozen: true,
      degraded: true,
      showUnlock: true,
      unlockValue: null,
      unlockMissingText: '预计解锁时间不可用（时钟不可信，不做推测）',
      showClock: true,
      clockTrusted: false,
      clockSourceText: sourceText,
      clockNote: null,
      observedAt: gate.observed_at,
      domainCode: gate.domain_code,
      domainGroupText: groupText,
      noticeText: '按 fail closed 处理：状态未知，不放行新增风险。',
      reasonLabel: label,
    };
  }

  const blocked = gate.blocked;
  const showUnlock = reason === 'daily_window' || reason === 'weekend_lock';
  const unlockValue =
    gate.unlock_at_beijing !== null && gate.unlock_at_beijing !== '' ? gate.unlock_at_beijing : null;
  const unlockMissingText =
    showUnlock && unlockValue === null ? '预计解锁时间不可用（后端未给出）' : null;

  let noticeText: string;
  if (blocked) {
    noticeText = '提交委托、手动模拟下单与策略入场入口当前禁用。';
  } else if (reason === 'disabled') {
    noticeText = '关闭是持久配置，直到显式重新启用；它不代表窗口判定为开放。';
  } else {
    noticeText = '当前不在时间禁入窗口。';
  }

  return {
    tone: blocked ? 'blocked' : reason === 'disabled' ? 'disabled' : 'open',
    headline: `时间禁入：${label}`,
    headlineIcon: blocked ? '■' : '○',
    badgeText: blocked ? '■ 暂不可新增风险' : reason === 'disabled' ? '○ 已关闭（显式配置）' : '○ 开放',
    badgeState: blocked ? 'waiting' : 'unmet',
    configBadgeText: gate.enabled ? '配置：启用' : null,
    frozen: blocked,
    degraded: false,
    showUnlock,
    unlockValue,
    unlockMissingText,
    showClock: true,
    clockTrusted: true,
    clockSourceText: sourceText,
    clockNote: null,
    observedAt: gate.observed_at,
    domainCode: gate.domain_code,
    domainGroupText: groupText,
    noticeText,
    reasonLabel: label,
  };
}
