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
import { renderTimeGateNoticeLine } from './time-gate-notice-line';
import { renderTimeGateStateLine } from './time-gate-state-line';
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

let lastInput: TimeGatePanelInput | null = null;
let dialog: DialogState | null = null;
let audit: TimeGateSetResult | null = null;
/** 已提交关闭、等待下一次快照更新（期间关闭入口禁用）。 */
let submitted = false;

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

/** 证据载荷：如实搬运快照里的时钟字段，界面不推断偏移量。 */
function buildEvidence(gate: TimeGateSnapshot | null): TimeGateSetRequest['evidence'] {
  if (gate === null) {
    return null;
  }
  const evidence: { source?: string; observed_at?: string; sync_healthy?: boolean } = {};
  if (gate.clock_source !== null && gate.clock_source !== '') {
    evidence.source = gate.clock_source;
  }
  if (gate.observed_at !== null && gate.observed_at !== '') {
    evidence.observed_at = gate.observed_at;
  }
  evidence.sync_healthy = gate.clock_status !== 'unavailable';
  return evidence;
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
    return;
  }

  const gate = input.gate ?? null;
  const state = deriveTimeGateState(gate);

  const container = create('div', 'time-gate');
  container.dataset.tone = state.tone;
  append(container, renderTimeGateStateLine(state));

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
    render();
    focusPanelHeading();
  } catch (error) {
    const code = extractTimeGateErrorCode(error);
    // 失败不得静默：即使对话框状态被意外清空，也重建为可见的失败态内联错误（B-2 第 3 条）。
    dialog = {
      ...current,
      phase: 'failed',
      error: { code, message: describeTimeGateError(code) },
      focus: 'retry',
    };
    render();
  }
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 渲染时间禁入面板。
 *
 * `loadState === 'ready'` 表示读到了一份新快照：此时清掉「已提交关闭」的等待态
 * （快照是唯一权威），但不本地改写 `enabled`。
 */
export function renderTimeGatePanel(input: TimeGatePanelInput): void {
  const isSnapshot = input.loadState === 'ready';
  lastInput = input;
  if (isSnapshot) {
    submitted = false;
    // 新快照只清「已提交等待态」；提交中的对话框必须保持打开（B-2 第 2 条）。
    if (dialog !== null && dialog.phase !== 'submitting') {
      dialog = null;
    }
  }
  render();
}
