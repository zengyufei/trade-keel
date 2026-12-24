/**
 * 时间禁入面板容器（设计契约 §3「组件与界面切片」· §5「二次确认交互」）。
 *
 * 职责：
 * - 消费快照里的时间禁入只读视图，按状态矩阵渲染状态行 / 解锁行 / 时钟行 / 原因码行 /
 *   边界说明 / 关闭入口；
 * - 管理「关闭时间禁入」的二次确认生命周期：打开对话框 → 提交 → 成功出审计卡 /
 *   失败留对话框并内联报错；
 * - 降级一律 fail closed：读不到状态、时钟不可信、字段矛盾都不放行新增风险。
 *
 * 纪律：界面不重算窗口 / 时区 / 倒计时；不写 enabled（快照是唯一权威）；
 * 不在 renderer 里发明 IPC 通道（写能力由 `time-gate-api.ts` 窄化解析）。
 */

import type { TimeGateWriter } from './time-gate-api';
import { createTimeGateOccurredAt, createTimeGateRequestId, TIME_GATE_ACTOR } from './time-gate-api';
import type {
  TimeGateLoadState,
  TimeGateSetRequest,
  TimeGateSetResult,
  TimeGateSnapshot,
  TimeGateState,
} from './time-gate-contract';
import {
  deriveTimeGateState,
  describeTimeGateError,
  extractTimeGateErrorCode,
  formatUnlockDisplay,
} from './time-gate-contract';
import { renderTimeGateAuditCard } from './time-gate-audit-card';
import type { TimeGateDialogFocus, TimeGateDialogPhase } from './time-gate-confirm-dialog';
import { renderTimeGateConfirmDialog } from './time-gate-confirm-dialog';
import { renderTimeGateClockRow } from './time-gate-clock-row';
import { renderTimeGateDisableControl, TIME_GATE_DISABLE_BUTTON_ID } from './time-gate-disable-control';
import { renderTimeGateDomainRow } from './time-gate-domain-row';
import { append, create, findById, markFocus, setAttr } from './time-gate-dom';
import {
  renderTimeGateErrorNote,
  renderTimeGateSupersededNote,
  TIME_GATE_ERROR_BAR_ID,
  TIME_GATE_SUPERSEDED_NOTE_ID,
} from './time-gate-error-note';
import { renderTimeGateNoticeLine } from './time-gate-notice-line';
import { renderTimeGateStateLine, TIME_GATE_STATE_LINE_ID } from './time-gate-state-line';
import { renderTimeGateUnlockRow } from './time-gate-unlock-row';

function requireElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`缺少界面元素 #${id}`);
  }
  return element as T;
}

const panelElement = requireElement<HTMLElement>('time-gate-panel');
const hostElement = requireElement<HTMLElement>('time-gate-host');
const statusElement = requireElement<HTMLElement>('time-gate-status');

/** 面板输入（由 `renderer.ts` 在读到快照 / 读取失败时给出）。 */
export interface TimeGatePanelInput {
  readonly loadState: TimeGateLoadState;
  readonly gate?: TimeGateSnapshot | null;
  readonly errorCode?: string;
  readonly onRetry?: () => void;
  /** 宿主写能力；为 null 表示宿主未提供关闭通道（入口禁用并给说明）。 */
  readonly writer: TimeGateWriter | null;
}

interface DialogState {
  phase: TimeGateDialogPhase;
  error: { readonly code: string; readonly message: string } | null;
  readonly requestId: string;
  readonly occurredAt: string;
  focus: TimeGateDialogFocus;
}

/**
 * 失败事实（设计契约 §5.4.1 / v1.4 §10.5）。
 *
 * 与快照无关：稳定码 +「操作未提交」是已经发生的历史事实，新快照只能证实或推翻
 * 「时间禁入仍为启用状态」这半句，不能改写失败本身。有效期到「重试」成功或用户
 * 点「取消」为止，不由刷新时间决定。
 */
interface FailureRecord {
  readonly code: string;
  readonly message: string;
}

let lastInput: TimeGatePanelInput | null = null;
let dialog: DialogState | null = null;
let audit: TimeGateSetResult | null = null;
/** 已提交关闭、等待下一次快照更新（期间关闭入口禁用）。 */
let submitted = false;
/** 最近一次失败的事实记录（跨快照存续）。 */
let failure: FailureRecord | null = null;

/* -------------------------------------------------------------------------- */
/* 摘要与载荷                                                                  */
/* -------------------------------------------------------------------------- */

function buildSummary(state: TimeGateState, gate: TimeGateSnapshot | null): string {
  if (gate === null) {
    return '当前状态：不可用';
  }
  const head = `当前状态：${state.reasonLabel}`;
  if (gate.reason === 'open') {
    return `${head} · 预计解锁：不适用（当前不在禁入窗口）`;
  }
  if (state.unlockValue !== null) {
    return `${head} · 预计解锁 ${formatUnlockDisplay(state.unlockValue)}`;
  }
  return `${head} · 预计解锁时间不可用`;
}

/** 证据载荷：如实搬运快照里的时钟字段，界面不推断偏移量（缺项按 null 归一）。 */
function buildEvidence(gate: TimeGateSnapshot | null): TimeGateSetRequest['evidence'] {
  if (gate === null) {
    return null;
  }
  return {
    source: gate.clock_source === null || gate.clock_source === '' ? null : gate.clock_source,
    observed_at: gate.observed_at === null || gate.observed_at === '' ? null : gate.observed_at,
    sync_healthy: gate.clock_status !== 'unavailable',
    offset_ms: null,
  };
}

/* -------------------------------------------------------------------------- */
/* 失败事实的可见表达（§10.5）                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 快照是否证伪了「时间禁入仍为启用状态」。
 *
 * 只有可信快照明确 `enabled === false` 才算证伪；快照缺失 / 不可用 / 时钟不可信 /
 * 字段矛盾一律按默认存续处理（不推翻失败事实）。
 */
function isFalsifiedBySnapshot(gate: TimeGateSnapshot | null, state: TimeGateState): boolean {
  if (gate === null || gate.enabled !== false) {
    return false;
  }
  return !state.degraded;
}

/**
 * 失败事实的界面表达：
 * - 快照未证伪 → 错误条（对话框已打开时由对话框内联显示，避免同一句文案重复）；
 * - 快照已证伪 → 替代说明（保留历史事实，不再陈述被推翻的当前状态）。
 */
function renderFailureNotice(
  gate: TimeGateSnapshot | null,
  state: TimeGateState,
  dialogRendered: boolean,
): HTMLElement | null {
  if (failure === null) {
    return null;
  }
  if (isFalsifiedBySnapshot(gate, state)) {
    return renderTimeGateSupersededNote(failure.code);
  }
  if (dialogRendered) {
    return null;
  }
  return renderTimeGateErrorNote({
    code: failure.code,
    message: failure.message,
    standalone: true,
  });
}

/* -------------------------------------------------------------------------- */
/* 渲染                                                                        */
/* -------------------------------------------------------------------------- */

function render(): void {
  const input = lastInput;
  hostElement.replaceChildren();
  statusElement.replaceChildren();

  if (input === null) {
    return;
  }

  if (input.loadState === 'loading') {
    setAttr(panelElement, 'aria-busy', 'true');
    statusElement.textContent = '正在读取时间禁入状态…';
    return;
  }

  setAttr(panelElement, 'aria-busy', 'false');

  if (input.loadState === 'error') {
    const code = input.errorCode ?? 'ipc_internal';
    statusElement.append(create('span', undefined, `时间禁入状态读取失败：${code}`));
    if (input.onRetry !== undefined) {
      const retry = create('button', 'time-gate__retry', '重试');
      retry.addEventListener('click', () => {
        input.onRetry?.();
      });
      statusElement.append(retry);
    }
    // 读取失败不得静默抹掉待处理的失败事实：错误条继续可见。
    const notice = renderFailureNotice(null, deriveTimeGateState(null), false);
    if (notice !== null) {
      append(hostElement, notice);
      markFocus(notice);
    }
    return;
  }

  const gate = input.gate ?? null;
  const state = deriveTimeGateState(gate);

  const container = create('div', 'time-gate');
  container.dataset.tone = state.tone;
  append(container, renderTimeGateStateLine(state));

  // 失败事实的表达紧跟状态区（状态区下方），不与状态行混排。
  const failureNotice = renderFailureNotice(gate, state, dialog !== null);
  if (failureNotice !== null) {
    append(container, failureNotice);
  }

  const rows = create('div', 'time-gate__rows');
  const unlockRow = renderTimeGateUnlockRow(state);
  if (unlockRow !== null) {
    append(rows, unlockRow);
  }
  if (state.showClock) {
    append(rows, renderTimeGateClockRow(state));
  }
  const domainRow = renderTimeGateDomainRow(state);
  if (domainRow !== null) {
    append(rows, domainRow);
  }
  append(container, rows);

  append(container, renderTimeGateNoticeLine(state));

  append(
    container,
    renderTimeGateDisableControl({
      state,
      enabled: gate !== null && gate.enabled,
      submitted,
      writerAvailable: input.writer !== null,
      onRequestDisable: () => {
        openDialog();
      },
    }),
  );

  append(hostElement, container);

  if (audit !== null) {
    append(hostElement, renderTimeGateAuditCard(audit));
  }

  if (dialog !== null) {
    append(
      hostElement,
      renderTimeGateConfirmDialog({
        summary: buildSummary(state, gate),
        phase: dialog.phase,
        error: dialog.error,
        focus: dialog.focus,
        onConfirm: () => {
          void submitDisable();
        },
        onCancel: () => {
          closeDialog();
        },
        onRetry: () => {
          if (dialog !== null) {
            dialog.phase = 'idle';
            dialog.error = null;
          }
          void submitDisable();
        },
      }),
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 交互                                                                        */
/* -------------------------------------------------------------------------- */

function focusTrigger(): void {
  markFocus(findById(hostElement, TIME_GATE_DISABLE_BUTTON_ID));
}

/** 成功后触发按钮已禁用：焦点落到面板标题，禁止丢到 body（B-1 第 4 条）。 */
function focusPanelHeading(): void {
  const heading =
    findById(panelElement, 'time-gate-heading') ?? document.getElementById('time-gate-heading');
  markFocus(heading);
}

/** 只有「快照可用 + 启用 + 状态未降级 + 写通道可用 + 未提交」才允许打开确认对话框。 */
function canOperate(): boolean {
  const input = lastInput;
  if (input === null || input.loadState !== 'ready' || input.writer === null || submitted) {
    return false;
  }
  const gate = input.gate ?? null;
  if (gate === null || !gate.enabled) {
    return false;
  }
  return !deriveTimeGateState(gate).degraded;
}

function openDialog(): void {
  if (!canOperate()) {
    return;
  }
  dialog = {
    phase: 'idle',
    error: null,
    requestId: createTimeGateRequestId(),
    occurredAt: createTimeGateOccurredAt(),
    focus: 'cancel',
  };
  render();
}

function closeDialog(): void {
  // 提交中不得关闭：Esc / 遮罩 / 取消按钮都走这里，统一忽略（B-2 第 1 条）。
  if (dialog !== null && dialog.phase === 'submitting') {
    return;
  }
  dialog = null;
  // 用户点「取消」＝失败提示到期（§10.5）：失败事实与替代说明一并撤下。
  failure = null;
  render();
  focusTrigger();
}

async function submitDisable(): Promise<void> {
  const input = lastInput;
  const writer = input?.writer ?? null;
  if (dialog === null || writer === null || dialog.phase === 'submitting') {
    return;
  }

  const gate = input?.gate ?? null;
  const current = dialog;
  dialog = { ...current, phase: 'submitting', error: null, focus: 'none' };
  render();

  try {
    const result = await writer.setTradeTimeGate({
      enabled: false,
      actor: TIME_GATE_ACTOR,
      request_id: current.requestId,
      occurred_at: current.occurredAt,
      evidence: buildEvidence(gate),
    });
    audit = result;
    submitted = true;
    dialog = null;
    // 重试成功＝失败提示到期（§10.5）。
    failure = null;
    render();
    focusPanelHeading();
  } catch (error) {
    const code = extractTimeGateErrorCode(error);
    // 失败不得静默：即使对话框状态被意外清空，也重建为可见的失败态内联错误（B-2 第 3 条）。
    const record = { code, message: describeTimeGateError(code) };
    failure = record;
    dialog = {
      ...current,
      phase: 'failed',
      error: record,
      focus: 'retry',
    };
    render();
  }
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

/** 当前焦点元素（真实 DOM 有 activeElement；替身 DOM 没有时返回 null）。 */
function currentActiveElement(): unknown {
  return (document as { activeElement?: unknown }).activeElement ?? null;
}

/** 焦点是否落在时间禁入面板内（刷新重绘后据此判断焦点是否会被丢掉）。 */
function focusInsidePanel(element: unknown): boolean {
  if (element === null || typeof element !== 'object') {
    return false;
  }
  const closest = (element as { closest?: unknown }).closest;
  if (typeof closest !== 'function') {
    return false;
  }
  return closest.call(element, '#time-gate-panel') !== null;
}

/**
 * 刷新后的焦点落点（§10.5）。
 *
 * 顺序：替代说明 → 错误条 → 状态区主句。有对话框时对话框自己已经落好焦点
 * （取消 / 重试 / 容器），不覆盖。
 */
function focusFailureOrStateLine(): void {
  const superseded = findById(hostElement, TIME_GATE_SUPERSEDED_NOTE_ID);
  if (superseded !== null) {
    markFocus(superseded);
    return;
  }
  const errorBar = findById(hostElement, TIME_GATE_ERROR_BAR_ID);
  if (errorBar !== null) {
    markFocus(errorBar);
    return;
  }
  const stateLine = findById(hostElement, TIME_GATE_STATE_LINE_ID);
  if (stateLine !== null) {
    markFocus(stateLine);
  }
}

/**
 * 渲染时间禁入面板。
 *
 * `loadState === 'ready'` 表示读到了一份新快照：此时清掉「已提交关闭」的等待态
 * （快照是唯一权威），但不本地改写 `enabled`。
 *
 * 新快照对失败态的影响（§10.5）：新快照只能证实或推翻「时间禁入仍为启用状态」。
 * - 证伪（快照 `enabled === false`）：关闭对话框，失败事实改由替代说明表达；
 * - 未证伪（仍为启用 / 快照缺失 / 不可用 / 时钟不可信）：失败对话框保留，
 *   摘要按新快照重算，错误码与「操作未提交」保持原样。
 */
export function renderTimeGatePanel(input: TimeGatePanelInput): void {
  const isSnapshot = input.loadState === 'ready';
  const previousFocus = currentActiveElement();
  // 刷新前焦点在面板内（或面板里有对话框）时，刷新后必须重新落点，不许掉到 body。
  const focusMustBeRestored = focusInsidePanel(previousFocus) || dialog !== null;
  let dialogClosedBySnapshot = false;

  lastInput = input;
  if (isSnapshot) {
    submitted = false;
    const gate = input.gate ?? null;
    const state = deriveTimeGateState(gate);
    // 提交中的对话框必须保持打开（B-2 第 2 条），本次改动不影响它。
    if (dialog !== null && dialog.phase !== 'submitting') {
      if (isFalsifiedBySnapshot(gate, state)) {
        dialog = null;
        dialogClosedBySnapshot = true;
      }
      // 否则（failed / idle）保留对话框：摘要按新快照在 render 时重算。
    }
  }

  render();

  if (isSnapshot && dialog === null && (dialogClosedBySnapshot || focusMustBeRestored)) {
    focusFailureOrStateLine();
  }
}
