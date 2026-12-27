/**
 * 连接与同步健康面板（#66 / REQ-T7-03 · 切片 B）。
 *
 * 边界（契约 R6 §3.3 / §4.3、R7 §3、R8 §1；设计 v1.2 §2 / §3 / §5 / §7）：
 *
 * 1. **只读呈现**：面板内没有任何交易动作控件；唯一的可聚焦控件是只读「刷新健康状态」。
 * 2. **数据入口最小化**：本模块只接受 `LiveHealthView`（或读取中 / 失败态的判别联合），
 *    不读取交易快照、不引用交易快照通道常量、不新增通道或字段。
 * 3. **渲染层不判定**：不设任何健康阈值常量、不复算新鲜度；`level` 只用于挑选**显示文案**
 *    （设计 §5.5 的固定映射，不产生新判定），绿色「安全」的唯一真值来源是视图里的
 *    `green_safety_allowed`（并与 `has_reconcile_result` 同时为真，G-01 方案 A）。
 * 4. **读数即清空**：进入读取中同一帧清空上一次视图的全部字段值（R8 §1.1）；
 *    失败态同样清空，不沿用上一次绿色安全或对账时间。
 * 5. **时间只给 UTC**：面板只呈现 ISO 8601 UTC 原串 + 「（UTC）」；不附本地时间、
 *    不做相对时间或倒计时。为满足设计 §9.1 `V-15` 的秒级规范，展示时去掉小数秒
 *    （同一时刻、UTC 不变，不改时区、不做本地化）。
 * 6. **账户**：只呈现主进程侧已掩码的 `account_masked` 原串，不二次掩码、不截断；
 *    读取中 / 失败态不出现任何账户形态字符串。
 */

import type { LiveHealthAlertView, LiveHealthView } from '../main/live-health-view';
import type { TradingMode } from '../trade/modes';
import { append, create, setAttr } from './time-gate-dom';

/* -------------------------------------------------------------------------- */
/* 输入契约                                                                    */
/* -------------------------------------------------------------------------- */

/** 健康读取通道的稳定失败码（R2 §18.9：只有这两个，不带堆栈 / 路径 / 参数）。 */
export type LiveHealthFailureCode = 'ipc_internal' | 'ipc_bad_args';

/**
 * 面板渲染入口的判别联合（R8 §1.3，取代 R7 §3.2 的 `loading(previous)`）。
 *
 * `loading` 分支**不携带任何字段**：这是「读取中清空全部旧值」的结构前提。
 * `failure` 的 `mode` 由接线层用页面上已显示的既有模式状态传入（R7 §3）：
 * `null` ⇒ M-10；`sandbox` / `demo` ⇒ M-12；`live` ⇒ M-10。
 */
export type LiveHealthPanelInput =
  | { readonly kind: 'view'; readonly view: LiveHealthView }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'failure';
      readonly code: LiveHealthFailureCode;
      readonly read_at: string;
      readonly mode: TradingMode | null;
    };

/* -------------------------------------------------------------------------- */
/* 固定文案                                                                    */
/* -------------------------------------------------------------------------- */

/** 底部边界句（设计 §2.1，刻意不含任何交易动作或暗示词）。 */
const HEALTH_NOTE = '本面板为只读健康信息：不提供任何交易动作，不改变风险与托管配置。';

/** 刷新控件文案（V-13：文案含「刷新健康状态」）。 */
const REFRESH_LABEL = '刷新健康状态';

/** 读取中主句（M-13）。 */
const LOADING_HEADLINE = '正在读取健康状态…';

/** 对账行前缀与三态文案（R6 §5.2）。 */
const RECONCILE_LABEL = '最后成功对账：';
const NO_RECONCILE_TEXT = '本次运行内尚无成功对账记录';
const HISTORY_NOTE = '历史记录，不代表本轮结论';

/** 状态区 meta（仅在拿到视图时出现）。 */
const EVALUATED_LABEL = '本次评估：';

/** 失败态的读取时刻措辞（C-5：固定「读取时间（本机）」，不叫「评估时刻」）。 */
const FAILURE_READ_LABEL = '读取时间（本机）：';

/** 主句（M-1 / M-2 / M-3）。 */
const HEADLINE_HEALTHY_SAFE = '同步健康 · 本轮对账通过';
const HEADLINE_HEALTHY_UNCONFIRMED = `同步健康 · ${NO_RECONCILE_TEXT}`;
const HEADLINE_DEGRADED = '同步降级 · 存在未知或未完成项';
const HEADLINE_FAILURE = '健康未知';
const HEADLINE_NON_LIVE = '当前模式无实盘健康语义';
const HEADLINE_NO_ALERT = '健康未知';

/** 徽章文案（图标 + 文字，颜色不是唯一信息载体）。 */
const BADGE_SAFE = '● 安全';
const BADGE_HEALTHY_UNCONFIRMED = '▲ 健康 · 未确认';
const BADGE_DEGRADED = '▲ 部分未知';
const BADGE_UNKNOWN = '▲ 状态未知';
const BADGE_UNAVAILABLE = '◌ 不可用';
const BADGE_NON_LIVE = '◌ 无实盘语义';
const BADGE_LOADING = '◌ 读取中';

/** 告警空态（M-1 / M-2）：中性一行，不进入 `<ul>`（`alerts.length = 0` 时 0 个 `<li>`）。 */
const NO_ALERTS_TEXT = '本轮无告警';

/**
 * 来源徽章文案（R11 §1.3 / 设计 v1.3 §3.5：逐字，不改字）。
 *
 * 界面**不推断来源**：取值只有视图里的 `data_source` 两个枚举，缺失或第三值由
 * 上游 fail-closed（R11 §1.2），本模块收到即视为无效载荷。
 */
const SOURCE_TEXT: Readonly<Record<LiveHealthView['data_source'], string>> = {
  synthetic: '本地合成数据（未接真实交易适配器）',
  adapter: '真实只读适配器',
};

/** 来源徽章图标（设计 v1.3 §3.5「图标 ◈ + 文字」；颜色不是唯一信息载体）。 */
const SOURCE_ICON = '◈';

/**
 * 来源行同排限定语（设计 v1.3 §3.5 逐字）。
 *
 * 刻意不含「安全」二字：状态词「安全」只在 M-1 的等级徽章出现，限定语复用会与
 * `A-03` 的「M-2 不出现『安全』」判据混淆。
 */
const SOURCE_NOTE = '绿色仅表示该数据来源链路自身健康，不代表真实账户的可信状态。';

/** 失败态固定行（V-07 / A-18；只给稳定短码，不给堆栈、路径、参数）。 */
function failureLine(code: LiveHealthFailureCode): string {
  return `健康快照未取得（${code}）`;
}

/** 非 live 模式的固定行（M-12；通道仍回 ipc_internal，本票不新增错误码）。 */
const NON_LIVE_LINE = '本票只覆盖 live 模式（ipc_internal）';

/* -------------------------------------------------------------------------- */
/* 显示文案映射（不产生判定）                                                  */
/* -------------------------------------------------------------------------- */

interface CategoryMeta {
  readonly label: string;
  readonly icon: string;
}

/** 四类告警的中文标签与固定图标（设计 §2.2；颜色复用既有语义别名）。 */
const CATEGORY_META: Readonly<Record<LiveHealthAlertView['category'], CategoryMeta>> = {
  connection: { label: '连接', icon: '●' },
  freshness: { label: '新鲜度', icon: '◷' },
  consistency: { label: '一致性', icon: '◇' },
  completeness: { label: '完整性', icon: '■' },
};

/** 显示排序的类别优先级（设计 §5.4）：最需要先恢复的连接在前。 */
const CATEGORY_ORDER: Readonly<Record<LiveHealthAlertView['category'], number>> = {
  connection: 0,
  freshness: 1,
  consistency: 2,
  completeness: 3,
};

/** `level=unknown` 的主句：优先按首要告警的 `diagnostic` 映射（设计 §5.5）。 */
const DIAGNOSTIC_HEADLINE: Readonly<Record<string, string>> = {
  query_failed: '健康未知 · 连接或同步失败',
  source_not_verified: '健康未知 · 连接或同步失败',
  snapshot_stale: '健康未知 · 数据已过期',
  snapshot_time_invalid: '健康未知 · 观测时间无效',
  'sync.unknown': '健康未知 · 同步结论未确认',
  rule_checks_not_evaluated: '健康未知 · 本轮对账未执行',
};

/** `level=unknown` 的主句：未收录 `diagnostic` 回落到类别级表述（设计 §5.5）。 */
const CATEGORY_HEADLINE: Readonly<Record<LiveHealthAlertView['category'], string>> = {
  connection: '健康未知 · 连接或同步失败',
  freshness: '健康未知 · 数据已过期',
  consistency: '健康未知 · 同步结论未确认',
  completeness: '健康未知 · 本轮对账未执行',
};

/* -------------------------------------------------------------------------- */
/* 状态规格                                                                    */
/* -------------------------------------------------------------------------- */

type StatusTone = 'ok' | 'warn' | 'bad' | 'missing' | 'unavailable';

interface StatusSpec {
  readonly tone: StatusTone;
  readonly badgeState: string;
  readonly badgeText: string;
  readonly headline: string;
    /** 是否展示「历史记录，不代表本轮结论」括注（仅 level ≠ healthy 且有对账时间）。 */
  readonly historicalNote: boolean;
}

function healthyStatus(view: LiveHealthView): StatusSpec {
  // G-01 方案 A：绿色「安全」只在 `green_safety_allowed` 与 `has_reconcile_result`
  // 同时为真时出现；其余情况（含防御性的 healthy + 无成功对账）强制不绿。
  const safe = view.green_safety_allowed === true && view.has_reconcile_result === true;
  if (safe) {
    return {
      tone: 'ok',
      badgeState: 'ready',
      badgeText: BADGE_SAFE,
      headline: HEADLINE_HEALTHY_SAFE,
      historicalNote: false,
    };
  }
  return {
    tone: 'warn',
    badgeState: 'degraded',
    badgeText: BADGE_HEALTHY_UNCONFIRMED,
    headline: HEADLINE_HEALTHY_UNCONFIRMED,
    historicalNote: false,
  };
}

function degradedStatus(): StatusSpec {
  return {
    tone: 'warn',
    badgeState: 'degraded',
    badgeText: BADGE_DEGRADED,
    headline: HEADLINE_DEGRADED,
    historicalNote: true,
  };
}

function unknownStatus(view: LiveHealthView): StatusSpec {
  const first = sortAlerts(view.alerts)[0];
  let headline = HEADLINE_NO_ALERT;
  if (first !== undefined) {
    headline =
      DIAGNOSTIC_HEADLINE[first.diagnostic] ??
      CATEGORY_HEADLINE[first.category] ??
      HEADLINE_NO_ALERT;
  }
  return {
    tone: 'bad',
    badgeState: 'not_ready',
    badgeText: BADGE_UNKNOWN,
    headline,
    historicalNote: true,
  };
}

/** `level` → 显示文案：这是**显示映射**，不产生任何新判定（设计 §5.5）。 */
const LEVEL_STATUS: Readonly<Record<string, (view: LiveHealthView) => StatusSpec>> = {
  healthy: healthyStatus,
  degraded: () => degradedStatus(),
  unknown: view => unknownStatus(view),
};

function statusFor(view: LiveHealthView): StatusSpec {
  const maker = LEVEL_STATUS[view.level];
  return maker === undefined ? unknownStatus(view) : maker(view);
}

/* -------------------------------------------------------------------------- */
/* 时间与排序                                                                  */
/* -------------------------------------------------------------------------- */

/** ISO 8601 UTC 带小数秒的形态（展示时归一到设计 §9.1 `V-15` 的秒级规范）。 */
const ISO_WITH_FRACTION = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d*Z$/;

/** 只做 UTC 秒级归一：不改时区、不本地化、不做相对时间。 */
function canonicalUtc(value: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const matched = ISO_WITH_FRACTION.exec(raw);
  return matched === null ? raw : `${matched[1]}Z`;
}

function utcLabel(value: string): string {
  return `${canonicalUtc(value)}（UTC）`;
}

/** 稳定显示排序：类别优先级 → `occurred_at` 升序 → `diagnostic` → `entity_masked`。 */
function sortAlerts(alerts: readonly LiveHealthAlertView[]): LiveHealthAlertView[] {
  return [...alerts].sort((left, right) => {
    const byCategory = CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category];
    if (byCategory !== 0) {
      return byCategory;
    }
    const byTime = left.occurred_at.localeCompare(right.occurred_at);
    if (byTime !== 0) {
      return byTime;
    }
    const byDiagnostic = left.diagnostic.localeCompare(right.diagnostic);
    if (byDiagnostic !== 0) {
      return byDiagnostic;
    }
    return left.entity_masked.localeCompare(right.entity_masked);
  });
}

/* -------------------------------------------------------------------------- */
/* DOM 解析与写入                                                              */
/* -------------------------------------------------------------------------- */

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`缺少界面元素 #${id}`);
  }
  return element as unknown as HTMLElement;
}

interface PanelElements {
  readonly panel: HTMLElement;
  readonly mode: HTMLElement;
  readonly account: HTMLElement;
  readonly refresh: HTMLButtonElement;
  readonly sourceHost: HTMLElement;
  readonly sourceBadge: HTMLElement;
  readonly sourceNote: HTMLElement;
  readonly status: HTMLElement;
  readonly meta: HTMLElement;
  readonly reconcile: HTMLElement;
  readonly alerts: HTMLElement;
  readonly empty: HTMLElement;
  readonly note: HTMLElement;
}

function resolveElements(): PanelElements {
  return {
    panel: requireElement('live-health-panel'),
    mode: requireElement('live-health-mode'),
    account: requireElement('live-health-account'),
    refresh: requireElement('live-health-refresh') as unknown as HTMLButtonElement,
    sourceHost: requireElement('live-health-host'),
    sourceBadge: requireElement('live-health-source'),
    sourceNote: requireElement('live-health-source-note'),
    status: requireElement('live-health-status'),
    meta: requireElement('live-health-meta'),
    reconcile: requireElement('live-health-reconcile'),
    alerts: requireElement('live-health-alerts'),
    empty: requireElement('live-health-alerts-empty'),
    note: requireElement('live-health-note'),
  };
}

function clear(element: HTMLElement): void {
  element.replaceChildren();
}

function setText(element: HTMLElement, text: string): void {
  element.textContent = text;
}

function setHidden(element: HTMLElement, hidden: boolean): void {
  (element as unknown as { hidden?: boolean }).hidden = hidden;
}

/**
 * 状态区写入（`role=status aria-live=polite`）。
 *
 * 仅在签名变化时重建：同一结论的重复拉取不重播长文本（V-10「不逐秒播报」）。
 * 换了状态元素（新 DOM）时无条件重建。
 */
let lastStatus: { readonly element: HTMLElement; readonly signature: string } | null = null;

function writeStatus(target: HTMLElement, spec: StatusSpec): void {
  const signature = `${spec.tone}|${spec.badgeState}|${spec.badgeText}|${spec.headline}`;
  if (lastStatus !== null && lastStatus.element === target && lastStatus.signature === signature) {
    return;
  }
  clear(target);
  const badge = create('span', 'badge');
  badge.dataset.state = spec.badgeState;
  badge.textContent = spec.badgeText;
  const headline = create('p', 'health-status__headline', spec.headline);
  append(target, badge);
  append(target, headline);
  target.dataset.tone = spec.tone;
  lastStatus = { element: target, signature };
}

/** 刷新控件：文案与类型恒定，读取中禁用（PMBot 2026-12-27 取严口径）。 */
function writeRefresh(button: HTMLButtonElement, loading: boolean): void {
  setText(button as unknown as HTMLElement, REFRESH_LABEL);
  button.type = 'button';
  button.disabled = loading;
  setAttr(button as unknown as HTMLElement, 'aria-disabled', loading ? 'true' : 'false');
}

function writeHead(
  elements: PanelElements,
  modeText: string,
  accountText: string,
): void {
  setText(elements.mode, modeText);
  setText(elements.account, accountText);
}

/**
 * 来源行写入（R11 §1.3 / 设计 v1.3 §3.5）。
 *
 * 徽章是**文本**（`role=note` 容器内的中性徽章），不是可聚焦控件：不设 `tabindex`、
 * 不用 `button`/`a`/`input`；`#live-health-refresh` 仍是面板内唯一可聚焦控件。
 * `aria-label` 取**去除装饰图标后的文案**（与设计 §6.3 骨架逐字一致），可见文本为
 * 「图标 + 同一文案」。
 */
function writeSource(elements: PanelElements, dataSource: LiveHealthView['data_source']): void {
  const text = SOURCE_TEXT[dataSource];
  setText(elements.sourceBadge, `${SOURCE_ICON} ${text}`);
  setAttr(elements.sourceBadge, 'data-state', 'plain');
  setAttr(elements.sourceBadge, 'aria-label', text);
  setText(elements.sourceNote, SOURCE_NOTE);
  setHidden(elements.sourceHost, false);
}

/** 来源行清空：读取中 / 失败态不沿用上一次来源（R11 §1.3、R8 §1 同口径）。 */
function clearSource(elements: PanelElements): void {
  clear(elements.sourceBadge);
  setAttr(elements.sourceBadge, 'aria-label', '');
  clear(elements.sourceNote);
  setHidden(elements.sourceHost, true);
}

/** 对账行三态（设计 §3.3 / R6 §5.2）。 */
function writeReconcile(elements: PanelElements, view: LiveHealthView, historicalNote: boolean): void {
  clear(elements.reconcile);
  const label = create('span', 'health-field__label', RECONCILE_LABEL);
  let valueText = NO_RECONCILE_TEXT;
  if (view.last_successful_reconcile_at !== null) {
    valueText = utcLabel(view.last_successful_reconcile_at);
    if (historicalNote) {
      valueText = `${valueText} · ${HISTORY_NOTE}`;
    }
  }
  const value = create('span', 'health-field__value', valueText);
  append(elements.reconcile, label);
  append(elements.reconcile, value);
}

function writeAlertItem(alert: LiveHealthAlertView): HTMLElement {
  const item = create('li', 'health-alert');
  const meta = CATEGORY_META[alert.category];
  const badge = create('span', 'badge');
  badge.dataset.state = 'degraded';
  badge.textContent = `${meta.icon} ${meta.label}`;
  const detail = create('span', 'health-alert__detail', alert.detail);
  const facts = create(
    'span',
    'health-alert__meta',
    `${alert.diagnostic} · ${alert.entity_masked} · ${utcLabel(alert.occurred_at)}`,
  );
  append(item, badge);
  append(item, detail);
  append(item, facts);
  return item;
}

function writeAlerts(elements: PanelElements, alerts: readonly LiveHealthAlertView[]): void {
  clear(elements.alerts);
  const sorted = sortAlerts(alerts);
  if (sorted.length === 0) {
    setText(elements.empty, NO_ALERTS_TEXT);
    setHidden(elements.empty, false);
    return;
  }
  setText(elements.empty, '');
  setHidden(elements.empty, true);
  for (const alert of sorted) {
    append(elements.alerts, writeAlertItem(alert));
  }
}

function assertView(view: LiveHealthView): void {
  const candidate = view as unknown as {
    mode?: unknown;
    account_masked?: unknown;
    level?: unknown;
    alerts?: unknown;
    data_source?: unknown;
  };
  const source = candidate === null ? undefined : candidate.data_source;
  if (
    candidate === null ||
    typeof candidate.mode !== 'string' ||
    typeof candidate.account_masked !== 'string' ||
    typeof candidate.level !== 'string' ||
    !Array.isArray(candidate.alerts) ||
    source === undefined ||
    !(source === 'synthetic' || source === 'adapter')
  ) {
    throw new TypeError('无效的健康视图载荷');
  }
}

/* -------------------------------------------------------------------------- */
/* 三态渲染                                                                    */
/* -------------------------------------------------------------------------- */

function renderView(elements: PanelElements, view: LiveHealthView): void {
  assertView(view);
  setAttr(elements.panel, 'aria-busy', 'false');
  writeRefresh(elements.refresh, false);
  writeHead(elements, `模式：${view.mode}`, `账户：${view.account_masked}`);
  writeSource(elements, view.data_source);

  const spec = statusFor(view);
  writeStatus(elements.status, spec);

  setText(elements.meta, `${EVALUATED_LABEL}${utcLabel(view.evaluated_at)}`);
  setHidden(elements.meta, false);

  elements.reconcile.className = 'health-field';
  writeReconcile(elements, view, spec.historicalNote);
  writeAlerts(elements, view.alerts);
  setText(elements.note, HEALTH_NOTE);
}

function renderLoading(elements: PanelElements): void {
  setAttr(elements.panel, 'aria-busy', 'true');
  writeRefresh(elements.refresh, true);

  // R8 §1.1：读取中同一帧清空六项旧值，只留读取中主句与徽章。
  writeHead(elements, '', '');
  clearSource(elements);
  writeStatus(elements.status, {
    tone: 'missing',
    badgeState: 'plain',
    badgeText: BADGE_LOADING,
    headline: LOADING_HEADLINE,
    historicalNote: false,
  });
  clear(elements.meta);
  clear(elements.reconcile);
  elements.reconcile.className = 'health-field';
  clear(elements.alerts);
  clear(elements.empty);
  setHidden(elements.empty, true);
  setText(elements.note, HEALTH_NOTE);
}

function renderFailure(
  elements: PanelElements,
  code: LiveHealthFailureCode,
  readAt: string,
  mode: TradingMode | null,
): void {
  setAttr(elements.panel, 'aria-busy', 'false');
  writeRefresh(elements.refresh, false);

  const nonLive = mode !== null && mode !== 'live';
  writeHead(elements, `模式：${mode === null ? '未提供' : mode}`, '');
  clearSource(elements);

  writeStatus(elements.status, {
    tone: 'unavailable',
    badgeState: 'failed',
    badgeText: nonLive ? BADGE_NON_LIVE : BADGE_UNAVAILABLE,
    headline: nonLive ? HEADLINE_NON_LIVE : HEADLINE_FAILURE,
    historicalNote: false,
  });

  // 失败态不出现 `evaluated_at` 视觉位：meta 清空，读取时刻落独立失败行。
  clear(elements.meta);
  clear(elements.reconcile);
  elements.reconcile.className = 'health-field health-failure';
  const line = create(
    'span',
    'health-field__value health-failure__line',
    nonLive ? NON_LIVE_LINE : failureLine(code),
  );
  const read = create(
    'span',
    'health-field__value health-failure__read',
    `${FAILURE_READ_LABEL}${utcLabel(readAt)}`,
  );
  append(elements.reconcile, line);
  append(elements.reconcile, read);

  clear(elements.alerts);
  clear(elements.empty);
  setHidden(elements.empty, true);
  setText(elements.note, HEALTH_NOTE);
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 渲染连接与同步健康面板。
 *
 * 每次调用都整体覆盖（不做增量合并）：`loading` 清空全部旧值；`failure` 清空上一次
 * 绿色安全与对账时间；`view` 以视图为唯一数据来源。
 */
export function renderLiveHealthPanel(input: LiveHealthPanelInput): void {
  const elements = resolveElements();
  if (input.kind === 'view') {
    renderView(elements, input.view);
    return;
  }
  if (input.kind === 'loading') {
    renderLoading(elements);
    return;
  }
  renderFailure(elements, input.code, input.read_at, input.mode);
}
