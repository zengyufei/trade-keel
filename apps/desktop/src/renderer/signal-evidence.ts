/**
 * 策略 B 信号证据面板渲染（REQ-T4-03 / 实现契约 v1.1 §7）。
 *
 * 口径：
 * - 只消费 `renderer.ts` 经只读 IPC 取到的一条 `SignalEvidenceRecord`；不订阅推送、
 *   不随交易快照刷新、不做任何写操作、不发起网络请求。
 * - 顺序固定：身份行 → 冻结横幅 → 结论带 → 触发与时效 → D1–D5 → R1–R6 → 版本条。
 * - 派生与文案一律来自 `../trade/signal-presentation`，本模块只排版；不重算价格、阈值、
 *   距离或根数，不把 null 显示成 0 / — / 空串。
 * - 回查是面板内只读预览：显示标的、周期、时点与查询参数，不请求网络。
 */

import type {
  SignalEvidenceContext,
  SignalEvidenceRecord,
  SignalObservationView,
} from '../trade/signal-evidence-contract';
import type {
  BExtremeEvidence,
  BMacdDivergenceEvidence,
  BRsiDivergenceEvidence,
  BSignal,
  BVolumeWeaknessEvidence,
  BZoneEvidence,
} from '../trade/strategy-b-v01';
import {
  AUXILIARY_NOTE,
  DECISION_REASONS_TITLE,
  deriveFreezeState,
  deriveSignalVerdict,
  describeDecisionReason,
  describeDirection,
  describeDivergence,
  describeInvalidationType,
  describeRejection,
  describeState,
  describeZoneSource,
  displayValue,
  formatFloat4,
  formatRatioPercent,
  formatUtcTime,
  GRADE_LABELS,
  INVALIDATION_NOTE,
  INVALIDATION_TITLE,
  isMissing,
  MISSING_LABEL,
  MISSING_REASON,
  NO_REFERENCE_TEXT,
  NO_SIGNAL_NOTE,
  NOT_RUN_TITLE,
  OBSERVATION_UNAVAILABLE,
  READONLY_DECLARATION,
  REFERENCE_POSITION_NOTE,
  REJECTION_TITLE,
  RULE_TRACE_TITLE,
  SAME_BAR_TITLE,
  TRIGGER_PERCENT_TEXT,
} from '../trade/signal-presentation';

/* -------------------------------------------------------------------------- */
/* 静态骨架引用                                                                */
/* -------------------------------------------------------------------------- */

function requireElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`缺少界面元素 #${id}`);
  }
  return element as T;
}

const panelElement = requireElement<HTMLElement>('signal-evidence-panel');
const recordIdElement = requireElement<HTMLElement>('signal-evidence-record-id');
const freezeBannerElement = requireElement<HTMLElement>('signal-freeze-banner');
const verdictElement = requireElement<HTMLElement>('signal-verdict');
const triggerElement = requireElement<HTMLElement>('signal-trigger');
const evidenceStackElement = requireElement<HTMLElement>('signal-evidence-stack');
const reasonsElement = requireElement<HTMLElement>('signal-reasons');
const versionElement = requireElement<HTMLElement>('signal-version');
const statusElement = requireElement<HTMLElement>('signal-evidence-status');

/* -------------------------------------------------------------------------- */
/* DOM 小工具（同时兼容真实 DOM 与单测的 fake DOM）                             */
/* -------------------------------------------------------------------------- */

type AttributeHost = {
  setAttribute?: (name: string, value: string) => void;
};

function setAttribute(element: HTMLElement, name: string, value: string): void {
  const host = element as unknown as AttributeHost;
  if (typeof host.setAttribute === 'function') {
    host.setAttribute(name, value);
  } else {
    (element as unknown as Record<string, string>)[name] = value;
  }
}

function create(tagName: string, className?: string, text?: string): HTMLElement {
  const element = document.createElement(tagName) as unknown as HTMLElement;
  if (className !== undefined) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

function appendAll(parent: HTMLElement, children: readonly HTMLElement[]): void {
  for (const child of children) {
    parent.append(child as unknown as Node);
  }
}

const BAR_MS: Readonly<Record<string, number>> = Object.freeze({
  '5m': 5 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
});

/** ISO 秒级精度（去掉毫秒，保留 Z）：查询参数按 K 线契约的 open_time 口径展示。 */
function isoSeconds(epochMs: number): string {
  const iso = new Date(epochMs).toISOString();
  return `${iso.slice(0, 19)}Z`;
}

/* -------------------------------------------------------------------------- */
/* 加载 / 空 / 错误三态                                                        */
/* -------------------------------------------------------------------------- */

export type SignalEvidenceStatusState = 'loading' | 'ready' | 'empty' | 'error';

/**
 * 状态区唯一写入口。
 * - `loading`：正在读取，`aria-busy=true`；
 * - `ready`：清空状态，不播报；
 * - `empty`：没有可展示的记录，无重试；
 * - `error`：脱敏错误文案 + 重试按钮（重试由 `renderer.ts` 提供，仍只读加载一次）。
 */
export function setSignalEvidenceStatus(
  state: SignalEvidenceStatusState,
  message?: string,
  onRetry?: () => void,
): void {
  statusElement.replaceChildren();
  statusElement.className = 'signal-evidence-status';
  statusElement.dataset.status = state;
  setAttribute(panelElement, 'aria-busy', state === 'loading' ? 'true' : 'false');

  if (state === 'ready') {
    statusElement.textContent = '';
    return;
  }

  if (state === 'loading') {
    statusElement.textContent = '正在读取信号记录…';
    return;
  }

  if (state === 'empty') {
    const line = create('span', undefined, message ?? '当前没有可展示的信号记录。');
    statusElement.append(line as unknown as Node);
    return;
  }

  const line = create('span', undefined, message ?? '信号记录读取失败。');
  line.className = 'signal-evidence-status__error';
  statusElement.append(line as unknown as Node);

  if (onRetry !== undefined) {
    const retry = create('button', 'signal-retry', '重试');
    retry.setAttribute?.('type', 'button');
    (retry as unknown as { type?: string }).type = 'button';
    retry.addEventListener('click', () => {
      onRetry();
    });
    statusElement.append(retry as unknown as Node);
  }

  const focusTarget = statusElement as unknown as { focus?: () => void };
  if (typeof focusTarget.focus === 'function') {
    focusTarget.focus();
  }
}

/* -------------------------------------------------------------------------- */
/* 通用块                                                                      */
/* -------------------------------------------------------------------------- */

function badge(text: string, dataKey: string, dataValue: string): HTMLElement {
  const element = create('span', 'signal-badge', text);
  element.dataset[dataKey] = dataValue;
  return element;
}

function metaLine(parts: readonly string[], className = 'signal-meta'): HTMLElement {
  return create('div', className, parts.join(' · '));
}

function sectionTitle(text: string): HTMLElement {
  return create('h3', 'signal-section__title', text);
}

/* -------------------------------------------------------------------------- */
/* 字段与时间                                                                  */
/* -------------------------------------------------------------------------- */

interface FieldOptions {
  readonly title?: string;
  readonly mono?: boolean;
  readonly missingText?: string;
}

/** 字段单元：label + 值；缺项固定「缺项 · 不可计算 · 数据不足或不可计算」。 */
function field(label: string, value: unknown, options: FieldOptions = {}): HTMLElement {
  const row = create('div', 'signal-field');
  row.append(create('span', 'signal-field__label', label) as unknown as Node);

  const valueElement = create('span', 'signal-field__value');
  const missingText = options.missingText ?? `${MISSING_LABEL} · ${MISSING_REASON}`;
  if (isMissing(value)) {
    valueElement.classList?.add('signal-field__value--missing');
    valueElement.dataset.missing = 'true';
    valueElement.dataset.missingReason = MISSING_REASON;
    valueElement.textContent = missingText;
  } else {
    if (options.mono === true) {
      valueElement.classList?.add('signal-field__value--mono');
    }
    valueElement.textContent = displayValue(value as string | number);
    if (options.title !== undefined) {
      (valueElement as unknown as { title?: string }).title = options.title;
    }
  }
  row.append(valueElement as unknown as Node);
  return row;
}

/** 浮点字段：4 位小数显示，title 保留原值。 */
function floatField(label: string, value: number | null | undefined): HTMLElement {
  const shown = formatFloat4(value);
  return field(label, shown, { title: value === null || value === undefined ? undefined : String(value) });
}

function timeField(label: string, value: string | null | undefined, missingText?: string): HTMLElement {
  return field(label, formatUtcTime(value), { title: value ?? undefined, missingText });
}

function utcText(value: string | null | undefined): string | null {
  return formatUtcTime(value);
}

/* -------------------------------------------------------------------------- */
/* 回查 K 线（面板内只读预览）                                                  */
/* -------------------------------------------------------------------------- */

function anchorDisabledReason(
  context: SignalEvidenceContext,
  bar: string | null | undefined,
  openTime: string | null | undefined,
): string | null {
  if (isMissing(context.instId) || isMissing(bar) || context.kline_jump !== 'preview_only') {
    return '不可回查：缺少标的或周期';
  }
  const barKey = String(bar);
  if (BAR_MS[barKey] === undefined) {
    return '不可回查：缺少标的或周期';
  }
  if (isMissing(openTime)) {
    return '不可回查：缺少可回查时点';
  }
  return null;
}

let anchorSequence = 0;

/** 一个时点 = 一个按钮；点击在同位置展开只读预览（不请求网络）。 */
function klineAnchor(
  context: SignalEvidenceContext,
  openTime: string | null | undefined,
  bar: string | null | undefined,
): HTMLElement {
  const wrapper = create('div', 'signal-kline');
  const reason = anchorDisabledReason(context, bar, openTime);
  anchorSequence += 1;
  const anchorId = `signal-kline-preview-${anchorSequence}`;

  if (reason !== null) {
    const disabled = create('button', 'signal-kline__button', '回查 K 线 · 时点不可用');
    (disabled as unknown as { type?: string }).type = 'button';
    (disabled as unknown as { disabled?: boolean }).disabled = true;
    setAttribute(disabled, 'aria-disabled', 'true');
    wrapper.append(disabled as unknown as Node);
    wrapper.append(create('span', 'signal-kline__note', reason) as unknown as Node);
    return wrapper;
  }

  const timeText = utcText(openTime) ?? String(openTime);
  const barText = String(bar);
  const button = create('button', 'signal-kline__button', `回查 K 线 · ${timeText}`);
  (button as unknown as { type?: string }).type = 'button';
  button.dataset.klineOpenTime = String(openTime);
  button.dataset.klineBar = barText;
  setAttribute(button, 'aria-label', `回查 K 线：${barText} · ${timeText}`);
  setAttribute(button, 'aria-expanded', 'false');
  setAttribute(button, 'aria-controls', anchorId);

  const preview = create('div', 'signal-kline__preview');
  preview.dataset.previewFor = anchorId;
  setAttribute(preview, 'id', anchorId);
  preview.dataset.previewOpen = 'false';

  button.addEventListener('click', () => {
    const isOpen = preview.dataset.previewOpen === 'true';
    preview.replaceChildren();
    if (isOpen) {
      preview.dataset.previewOpen = 'false';
      setAttribute(button, 'aria-expanded', 'false');
      return;
    }
    const baseMs = Date.parse(String(openTime));
    const end = isoSeconds(baseMs + (BAR_MS[barText] ?? 0));
    const provenanceNote =
      context.instrument_provenance === 'synthetic_fixture' ? '（合成样本标的）' : '';
    preview.append(
      create(
        'p',
        'signal-kline__target',
        `回查目标：${String(context.instId)}${provenanceNote} · ${barText} · ${timeText}`,
      ) as unknown as Node,
    );
    preview.append(
      create(
        'p',
        'signal-kline__query',
        `查询参数：start=${String(openTime)} end=${end} only_closed=true`,
      ) as unknown as Node,
    );
    preview.dataset.previewOpen = 'true';
    setAttribute(button, 'aria-expanded', 'true');
  });

  wrapper.append(button as unknown as Node, preview as unknown as Node);
  return wrapper;
}

/* -------------------------------------------------------------------------- */
/* 证据来源                                                                    */
/* -------------------------------------------------------------------------- */

interface EvidenceSources {
  readonly signal: BSignal | null;
  readonly observation: SignalObservationView | null;
  readonly zone: BZoneEvidence | null;
  readonly previousExtreme: BExtremeEvidence | null;
  readonly newExtreme: BExtremeEvidence | null;
  readonly macd: BMacdDivergenceEvidence | null;
  readonly rsi: BRsiDivergenceEvidence | null;
  readonly volume: BVolumeWeaknessEvidence | null;
  readonly direction: 'long' | 'short' | null;
}

function collectSources(record: SignalEvidenceRecord): EvidenceSources {
  const signal = record.output.signal;
  const observation = record.observation;
  return {
    signal,
    observation,
    zone: signal?.zone ?? observation?.zone ?? null,
    previousExtreme: signal?.previous_extreme ?? observation?.previous_extreme ?? null,
    newExtreme: signal?.new_extreme ?? observation?.new_extreme ?? null,
    macd: signal?.macd_divergence ?? observation?.macd_divergence ?? null,
    rsi: signal?.rsi_divergence ?? observation?.rsi_divergence ?? null,
    volume: signal?.volume_weakening ?? observation?.volume_weakening ?? null,
    direction: signal?.direction ?? observation?.direction ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* 身份行                                                                      */
/* -------------------------------------------------------------------------- */

function renderIdentity(record: SignalEvidenceRecord, sources: EvidenceSources): void {
  const output = record.output;
  recordIdElement.replaceChildren();

  const head = create('div', 'signal-identity');
  head.append(create('span', 'signal-identity__record', `记录档案：${record.record_id}`) as unknown as Node);

  const directionText = describeDirection(sources.direction);
  head.append(
    create(
      'span',
      'signal-identity__direction',
      directionText === null
        ? '方向：未记录（signal 与 observation 均无方向）'
        : `方向：${directionText}`,
    ) as unknown as Node,
  );

  head.append(
    create('span', 'signal-identity__sample', `样本标识：${output.sample_id}`) as unknown as Node,
  );

  const reasons = output.decision_reasons;
  const stateText =
    output.signal === null && output.state === 'waiting_trigger' && reasons.includes('no_macd_divergence')
      ? '等待触发 · 未成立'
      : describeState(output.state);
  head.append(badge(`状态：${stateText}`, 'signalState', output.state) as unknown as Node);

  const conclusionText =
    output.conclusion === 'PASS'
      ? '回放：已执行（PASS）'
      : output.conclusion === 'NOT RUN'
        ? '回放：未运行（NOT RUN）'
        : '回放：结论未知';
  head.append(badge(conclusionText, 'conclusion', output.conclusion) as unknown as Node);

  const context = record.context;
  const instrumentText =
    isMissing(context.instId) && isMissing(context.bar)
      ? '标的：未标注（样本无标的） · 周期：未标注'
      : `标的：${displayValue(context.instId)} · 周期：${displayValue(context.bar)}`;
  head.append(create('span', 'signal-identity__instrument', instrumentText) as unknown as Node);

  recordIdElement.append(head as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 冻结横幅                                                                    */
/* -------------------------------------------------------------------------- */

function renderFreezeBanner(record: SignalEvidenceRecord): void {
  const freeze = deriveFreezeState(record.output.parameter_status);
  freezeBannerElement.replaceChildren();
  freezeBannerElement.dataset.state = freeze.dataState;
  freezeBannerElement.dataset.variant = freeze.variant;
  freezeBannerElement.className = `signal-freeze-banner signal-freeze-banner--${freeze.variant}`;

  const head = create('div', 'signal-freeze-banner__head');
  head.append(badge(freeze.badge, 'freezeState', freeze.dataState) as unknown as Node);
  head.append(create('span', 'signal-freeze-banner__text', freeze.banner) as unknown as Node);
  freezeBannerElement.append(head as unknown as Node);

  const reference = create('p', 'signal-freeze-banner__ref');
  if (freeze.refKind !== 'none') {
    reference.append(create('span', undefined, '决定引用：') as unknown as Node);
  }
  if (freeze.refKind === 'url') {
    const link = create('a', 'signal-external-ref', freeze.refText);
    (link as unknown as { href?: string }).href = freeze.refText;
    setAttribute(link, 'rel', 'noreferrer');
    reference.append(link as unknown as Node);
  } else {
    reference.append(
      create(
        'span',
        freeze.refKind === 'none' ? 'signal-freeze-banner__ref-none' : 'signal-mono',
        freeze.refText === NO_REFERENCE_TEXT ? NO_REFERENCE_TEXT : freeze.refText,
      ) as unknown as Node,
    );
  }
  freezeBannerElement.append(reference as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 结论带                                                                      */
/* -------------------------------------------------------------------------- */

function renderVerdict(record: SignalEvidenceRecord): void {
  const verdict = deriveSignalVerdict(record);
  verdictElement.replaceChildren();
  verdictElement.dataset.verdict = verdict.verdict;
  verdictElement.dataset.tone = verdict.tone;

  if (verdict.inconsistency !== undefined) {
    verdictElement.append(
      create('p', 'signal-inconsistency', verdict.inconsistency) as unknown as Node,
    );
  }

  const strip = create('div', 'signal-verdict__strip');
  const textBlock = create('div', 'signal-verdict__text');
  textBlock.append(create('strong', 'signal-verdict__headline', verdict.headline) as unknown as Node);
  textBlock.append(create('span', 'signal-verdict__subline', verdict.subline) as unknown as Node);
  strip.append(textBlock as unknown as Node);
  strip.append(create('span', 'signal-verdict__readonly', READONLY_DECLARATION) as unknown as Node);
  verdictElement.append(strip as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 触发与时效                                                                  */
/* -------------------------------------------------------------------------- */

function distanceText(record: SignalEvidenceRecord, sources: EvidenceSources): string {
  const signal = sources.signal;
  if (signal !== null) {
    return `已穿越阈值（触发收盘 ${signal.close}）`;
  }
  const observation = sources.observation;
  if (observation === null) {
    return OBSERVATION_UNAVAILABLE;
  }
  const distance = observation.distance_to_trigger;
  if (isMissing(distance)) {
    return OBSERVATION_UNAVAILABLE;
  }
  const numeric = Number(String(distance));
  if (Number.isFinite(numeric) && numeric <= 0) {
    return isMissing(observation.current_close)
      ? '已穿越阈值'
      : `已穿越阈值（当前收盘 ${observation.current_close}）`;
  }
  const ratio = formatRatioPercent(observation.distance_ratio) ?? MISSING_LABEL;
  return `距 ${TRIGGER_PERCENT_TEXT} 阈值还差 ${String(distance)}（${ratio}）`;
}

function waitText(record: SignalEvidenceRecord, sources: EvidenceSources): string {
  const maxFallback = record.output.params.wait_max_5m_bars;
  const observation = sources.observation;
  if (observation !== null) {
    if (isMissing(observation.wait_bar_index) || isMissing(observation.wait_max_5m_bars) ||
      isMissing(observation.remaining_bars)) {
      return OBSERVATION_UNAVAILABLE;
    }
    return `第 ${observation.wait_bar_index} 根 / 共 ${observation.wait_max_5m_bars} 根 · 剩余 ${
      observation.remaining_bars
    } 根`;
  }
  const signal = sources.signal;
  if (signal !== null) {
    const max = isMissing(maxFallback) ? 12 : maxFallback;
    const remaining = max - signal.wait_bar_index;
    return `第 ${signal.wait_bar_index} 根 / 共 ${max} 根 · 剩余 ${remaining} 根`;
  }
  return OBSERVATION_UNAVAILABLE;
}

function expiryText(record: SignalEvidenceRecord, sources: EvidenceSources): string {
  const observation = sources.observation;
  const signal = sources.signal;
  if (observation !== null && !isMissing(observation.expires_at)) {
    return `最后可触发根 ${utcText(observation.expires_at) ?? String(observation.expires_at)}`;
  }
  if (signal !== null) {
    return `最后可触发根 ${utcText(signal.trigger_open_time) ?? signal.trigger_open_time}`;
  }
  const invalidation = record.output.invalidation;
  if (invalidation !== null) {
    const time = utcText(invalidation.time) ?? invalidation.time;
    const bar = utcText(invalidation.bar) ?? invalidation.bar;
    return `失效时点 ${time} · bar ${bar}`;
  }
  return OBSERVATION_UNAVAILABLE;
}

type ConditionState = 'met' | 'unmet' | 'missing' | 'none' | 'waiting' | 'rejected';

interface ConditionRow {
  readonly label: string;
  readonly state: ConditionState;
  readonly text: string;
}

const CONDITION_ICON: Readonly<Record<ConditionState, string>> = Object.freeze({
  met: '✓ 已满足',
  unmet: '✗ 未满足',
  missing: `◌ ${MISSING_LABEL}`,
  none: '· 尚无记录',
  waiting: '◐ 等待中',
  rejected: '✗ 已拒绝',
});

function conditionRows(record: SignalEvidenceRecord, sources: EvidenceSources): readonly ConditionRow[] {
  const output = record.output;
  const signal = sources.signal;
  const hasEvidence = sources.zone !== null || signal !== null || record.observation !== null;
  const rows: ConditionRow[] = [];

  const evidenceRow = (label: string, present: boolean): ConditionRow =>
    present
      ? { label, state: 'met', text: CONDITION_ICON.met }
      : { label, state: 'none', text: CONDITION_ICON.none };

  rows.push(evidenceRow('触及关键位 / 区域', sources.zone !== null));
  rows.push(evidenceRow('关键区内已确认极值', sources.previousExtreme !== null && sources.newExtreme !== null));

  const booleanRow = (label: string, evidence: { readonly satisfied: boolean } | null): ConditionRow => {
    if (evidence === null) {
      return hasEvidence
        ? { label, state: 'missing', text: CONDITION_ICON.missing }
        : { label, state: 'none', text: CONDITION_ICON.none };
    }
    return evidence.satisfied
      ? { label, state: 'met', text: CONDITION_ICON.met }
      : { label, state: 'unmet', text: CONDITION_ICON.unmet };
  };

  rows.push(booleanRow('MACD 背离（硬条件）', sources.macd));
  rows.push(booleanRow('RSI 背离（辅助）', sources.rsi));
  rows.push(booleanRow('量能走弱（辅助）', sources.volume));

  const observation = sources.observation;
  if (signal !== null) {
    rows.push({
      label: '等待触发（1–12 根）',
      state: signal.wait_bar_index >= 1 && signal.wait_bar_index <= 12 ? 'met' : 'unmet',
      text: signal.wait_bar_index >= 1 && signal.wait_bar_index <= 12
        ? CONDITION_ICON.met
        : CONDITION_ICON.unmet,
    });
    rows.push({ label: '收盘穿越 23.6% 阈值', state: 'met', text: CONDITION_ICON.met });
  } else if (observation !== null) {
    rows.push({ label: '等待触发（1–12 根）', state: 'waiting', text: CONDITION_ICON.waiting });
    rows.push({ label: '收盘穿越 23.6% 阈值', state: 'unmet', text: CONDITION_ICON.unmet });
  } else {
    rows.push({ label: '等待触发（1–12 根）', state: 'none', text: CONDITION_ICON.none });
    rows.push({ label: '收盘穿越 23.6% 阈值', state: 'none', text: CONDITION_ICON.none });
  }

  if (output.rejection_reason !== null) {
    rows.push({ label: '后端入场准入', state: 'rejected', text: CONDITION_ICON.rejected });
  } else if (output.conclusion === 'NOT RUN') {
    rows.push({ label: '后端入场准入', state: 'none', text: '· 未运行' });
  } else if (signal !== null) {
    rows.push({ label: '后端入场准入', state: 'met', text: CONDITION_ICON.met });
  } else {
    rows.push({ label: '后端入场准入', state: 'none', text: '· 等待中' });
  }

  return rows;
}

function renderChecklist(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const list = create('div', 'signal-conditions');
  list.append(create('span', 'signal-card__subtitle', '条件清单') as unknown as Node);
  for (const row of conditionRows(record, sources)) {
    const item = create('div', 'signal-condition');
    item.dataset.conditionState = row.state;
    item.append(create('span', 'signal-condition__label', row.label) as unknown as Node);
    item.append(create('span', 'signal-condition__state', row.text) as unknown as Node);
    list.append(item as unknown as Node);
  }
  return list;
}

function triggerReferenceLine(sources: EvidenceSources): string {
  if (sources.direction === 'long') {
    return '规则摘要：做多时 23.6% 触发阈值 = 锚点 B + 0.236 × range（原值照显，界面不复算）。';
  }
  if (sources.direction === 'short') {
    return '规则摘要：做空时 23.6% 触发阈值为锚点 B − 0.236 × range 的镜像位（原值照显，界面不复算）。';
  }
  return '规则摘要：方向未记录，阈值规则按回放输出原值照显，界面不复算。';
}

const VALIDITY_RULE_TEXT = '仅收盘价穿越，影线不算；确认后第 1–12 根 5m 可触发，第 13 根到期。';

function renderTrigger(record: SignalEvidenceRecord, sources: EvidenceSources): void {
  const signal = sources.signal;
  const observation = sources.observation;
  const context = record.context;
  triggerElement.replaceChildren();

  const card = create('div', 'signal-card signal-trigger-card');
  card.append(sectionTitle('触发与时效') as unknown as Node);
  card.append(create('p', 'signal-card__note', triggerReferenceLine(sources)) as unknown as Node);
  card.append(create('p', 'signal-card__note', VALIDITY_RULE_TEXT) as unknown as Node);

  const fields = create('div', 'signal-fields');

  const directionText = describeDirection(sources.direction);
  fields.append(field('方向', directionText, { missingText: '缺项 · 方向未记录' }) as unknown as Node);

  const anchorA = signal?.fib_anchor_a ?? observation?.fib_anchor_a ?? null;
  const anchorB = signal?.fib_anchor_b ?? observation?.fib_anchor_b ?? null;
  const range = signal?.fib_range ?? observation?.fib_range ?? null;
  const threshold = signal?.trigger_threshold ?? observation?.trigger_threshold ?? null;
  const noSetupText = '不可计算（尚无已确认 setup）';
  const canCompute = signal !== null || observation !== null;

  fields.append(
    field('锚点 A', canCompute ? anchorA : null, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field('锚点 B', canCompute ? anchorB : null, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field('range', canCompute ? range : null, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field(
      `${TRIGGER_PERCENT_TEXT} 触发阈值`,
      canCompute ? threshold : null,
      { mono: true, missingText: noSetupText },
    ) as unknown as Node,
  );

  const fib38 = signal?.fib_38_2 ?? null;
  const fib66 = signal?.fib_66_7 ?? null;
  const target38 = signal?.target_38_2 ?? null;
  const target66 = signal?.target_66_7 ?? null;
  fields.append(
    field('38.2% 参考位', fib38, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field('66.7% 参考位', fib66, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field('38.2% 目标参考', target38, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(
    field('66.7% 目标参考', target66, { mono: true, missingText: noSetupText }) as unknown as Node,
  );
  fields.append(create('p', 'signal-card__note signal-card__note--inline', REFERENCE_POSITION_NOTE) as unknown as Node);

  fields.append(field('触发距离', distanceText(record, sources)) as unknown as Node);
  fields.append(field('已等待 / 剩余根数', waitText(record, sources)) as unknown as Node);
  fields.append(field('到期', expiryText(record, sources)) as unknown as Node);
  card.append(fields as unknown as Node);

  if (signal !== null) {
    const recordFields = create('div', 'signal-fields');
    recordFields.append(timeField('setup 确认时点', signal.setup_confirm_time) as unknown as Node);
    recordFields.append(timeField('触发根 open_time', signal.trigger_open_time) as unknown as Node);
    recordFields.append(timeField('触发根 close_time', signal.trigger_close_time) as unknown as Node);
    recordFields.append(field('触发根序号', signal.trigger_index) as unknown as Node);
    recordFields.append(field('触发前已等待根数', signal.wait_bar_index) as unknown as Node);
    recordFields.append(timeField('提交时点', signal.submit_time) as unknown as Node);
    recordFields.append(
      field(
        '成交时点',
        isMissing(signal.fill_time) ? null : utcText(signal.fill_time),
        { missingText: '未成交（无成交时点）' },
      ) as unknown as Node,
    );
    card.append(create('span', 'signal-card__subtitle', '触发记录') as unknown as Node);
    card.append(recordFields as unknown as Node);
  }

  const anchors = create('div', 'signal-anchors');
  if (signal !== null) {
    anchors.append(klineAnchor(context, signal.trigger_open_time, '5m') as unknown as Node);
  }
  const invalidation = record.output.invalidation;
  if (invalidation !== null) {
    anchors.append(klineAnchor(context, invalidation.bar, '5m') as unknown as Node);
  }
  if (signal === null && invalidation === null) {
    const reason = isMissing(context.instId) || isMissing(context.bar) || context.kline_jump !== 'preview_only'
      ? '不可回查：缺少标的或周期'
      : '不可回查：缺少可回查时点';
    const disabled = create('button', 'signal-kline__button', '回查 K 线 · 时点不可用');
    (disabled as unknown as { type?: string }).type = 'button';
    (disabled as unknown as { disabled?: boolean }).disabled = true;
    setAttribute(disabled, 'aria-disabled', 'true');
    anchors.append(disabled as unknown as Node);
    anchors.append(create('span', 'signal-kline__note', reason) as unknown as Node);
  }
  card.append(anchors as unknown as Node);
  card.append(renderChecklist(record, sources) as unknown as Node);

  triggerElement.append(card as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 证据清单 D1–D5                                                              */
/* -------------------------------------------------------------------------- */

function evidenceStatusBadge(state: ConditionState, override?: string): HTMLElement {
  const text = override ?? CONDITION_ICON[state];
  const element = create('span', 'signal-badge signal-badge--evidence', text);
  element.dataset.evidenceState = state;
  return element;
}

interface EvidenceCardHeader {
  readonly card: HTMLElement;
  readonly body: HTMLElement;
  readonly anchors: HTMLElement;
}

function evidenceCard(
  id: string,
  title: string,
  tier: 'hard' | 'aux' | 'context',
  status: ConditionState,
  statusText?: string,
): EvidenceCardHeader {
  const card = create('div', 'signal-evidence-card');
  card.dataset.evidenceId = id;
  card.dataset.tier = tier;

  const head = create('div', 'signal-evidence-card__head');
  const titleWrap = create('div', 'signal-evidence-card__title-wrap');
  titleWrap.append(create('span', 'signal-evidence-card__title', title) as unknown as Node);
  if (tier === 'hard') {
    titleWrap.append(create('span', 'signal-tag signal-tag--hard', '硬条件') as unknown as Node);
  } else if (tier === 'aux') {
    titleWrap.append(create('span', 'signal-tag signal-tag--aux', '辅助') as unknown as Node);
  }
  head.append(titleWrap as unknown as Node);
  head.append(evidenceStatusBadge(status, statusText) as unknown as Node);
  card.append(head as unknown as Node);

  const body = create('div', 'signal-evidence-card__body');
  const anchors = create('div', 'signal-anchors');
  card.append(body as unknown as Node, anchors as unknown as Node);
  return { card, body, anchors };
}

function renderZoneCard(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const zone = sources.zone;
  const card = evidenceCard(
    'D1',
    'D1 关键位 / 区域',
    'context',
    zone === null ? 'none' : 'met',
    zone === null ? CONDITION_ICON.none : CONDITION_ICON.met,
  );
  if (zone === null) {
    card.body.textContent = NO_SIGNAL_NOTE;
    return card.card;
  }

  const fields = create('div', 'signal-fields');
  const sourceLabel = describeZoneSource(zone.source);
  fields.append(
    field('关键位来源', `${sourceLabel}（${zone.source}）`, { title: zone.source }) as unknown as Node,
  );
  fields.append(field('周期', zone.timeframe, { mono: true }) as unknown as Node);
  fields.append(timeField('来源时点', zone.source_time) as unknown as Node);
  fields.append(timeField('确认时点', zone.confirm_time) as unknown as Node);
  fields.append(timeField('可用时点', zone.available_at) as unknown as Node);
  fields.append(field('中心价', zone.center_price, { mono: true }) as unknown as Node);
  fields.append(field('ATR(14,1h)', zone.atr_1h, { mono: true }) as unknown as Node);
  fields.append(
    field('区间', `${zone.lower} – ${zone.upper}`, { mono: true, title: `${zone.lower}–${zone.upper}` }) as unknown as Node,
  );
  fields.append(
    create('p', 'signal-card__note signal-card__note--inline', '区间 = 中心价 ± 0.25 × ATR(14,1h)（冻结）') as unknown as Node,
  );
  card.body.append(fields as unknown as Node);

  const bar = zone.timeframe;
  card.anchors.append(klineAnchor(record.context, zone.source_time, bar) as unknown as Node);
  card.anchors.append(klineAnchor(record.context, zone.confirm_time, bar) as unknown as Node);
  card.anchors.append(klineAnchor(record.context, zone.available_at, bar) as unknown as Node);
  return card.card;
}

function extremeFields(label: string, extreme: BExtremeEvidence | null): HTMLElement[] {
  if (extreme === null) {
    return [field(`${label}时点`, null) as unknown as HTMLElement];
  }
  return [
    timeField(`${label}中心 K 线 open`, extreme.center_open_time),
    timeField(`${label}中心 K 线 close`, extreme.center_close_time),
    timeField(`${label}确认时点`, extreme.confirm_time),
    field(`${label}价格`, extreme.price, { mono: true }),
    floatField(`${label} DIF`, extreme.dif),
    floatField(`${label} RSI`, extreme.rsi),
    field(`${label}成交量`, extreme.volume, { mono: true }),
  ];
}

function renderMacdCard(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const macd = sources.macd;
  const status: ConditionState = macd === null ? 'missing' : macd.satisfied ? 'met' : 'unmet';
  const statusText =
    macd === null
      ? CONDITION_ICON.missing
      : macd.satisfied
        ? CONDITION_ICON.met
        : '✗ 未满足（硬条件）';
  const card = evidenceCard('D2', 'D2 价格极值与 MACD 背离', 'hard', status, statusText);

  if (macd === null) {
    card.body.textContent = MISSING_LABEL;
    return card.card;
  }

  const fields = create('div', 'signal-fields');
  fields.append(field('背离方向', describeDivergence(macd.direction)) as unknown as Node);
  fields.append(field('价格条件', macd.price_condition ? '已满足' : '未满足') as unknown as Node);
  fields.append(field('DIF 条件', macd.dif_condition ? '已满足' : '未满足') as unknown as Node);
  fields.append(
    field('结论', macd.satisfied ? '已满足（硬条件）' : '未满足（硬条件）') as unknown as Node,
  );
  fields.append(floatField('前极值 DIF（previous_dif）', macd.previous_dif) as unknown as Node);
  fields.append(floatField('新极值 DIF（new_dif）', macd.new_dif) as unknown as Node);
  appendAll(fields, extremeFields('前极值', macd.previous_extreme ?? sources.previousExtreme));
  appendAll(fields, extremeFields('新极值', macd.new_extreme ?? sources.newExtreme));
  card.body.append(fields as unknown as Node);

  const previousExtreme = macd.previous_extreme ?? sources.previousExtreme;
  const newExtreme = macd.new_extreme ?? sources.newExtreme;
  if (previousExtreme !== null) {
    card.anchors.append(klineAnchor(record.context, previousExtreme.center_open_time, '5m') as unknown as Node);
    card.anchors.append(klineAnchor(record.context, previousExtreme.confirm_time, '5m') as unknown as Node);
  }
  if (newExtreme !== null) {
    card.anchors.append(klineAnchor(record.context, newExtreme.center_open_time, '5m') as unknown as Node);
    card.anchors.append(klineAnchor(record.context, newExtreme.confirm_time, '5m') as unknown as Node);
  }
  return card.card;
}

function renderRsiCard(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const rsi = sources.rsi;
  const status: ConditionState = rsi === null ? 'missing' : rsi.satisfied ? 'met' : 'unmet';
  const statusText = rsi === null
    ? CONDITION_ICON.missing
    : rsi.satisfied
      ? CONDITION_ICON.met
      : '✗ 未满足（辅助，不阻断）';
  const card = evidenceCard('D3', 'D3 RSI 背离', 'aux', status, statusText);
  card.body.append(create('p', 'signal-card__note', AUXILIARY_NOTE) as unknown as Node);

  if (rsi === null) {
    card.body.append(create('span', 'signal-field__value signal-field__value--missing', MISSING_LABEL) as unknown as Node);
    return card.card;
  }

  const fields = create('div', 'signal-fields');
  fields.append(field('背离方向', describeDivergence(rsi.direction)) as unknown as Node);
  fields.append(floatField('前 RSI', rsi.previous_rsi) as unknown as Node);
  fields.append(floatField('新 RSI', rsi.new_rsi) as unknown as Node);
  fields.append(field('结论', rsi.satisfied ? '已满足（辅助）' : '未满足（辅助，不阻断）') as unknown as Node);
  card.body.append(fields as unknown as Node);

  const previousExtreme = sources.previousExtreme;
  const newExtreme = sources.newExtreme;
  if (previousExtreme !== null) {
    card.anchors.append(klineAnchor(record.context, previousExtreme.confirm_time, '5m') as unknown as Node);
  }
  if (newExtreme !== null) {
    card.anchors.append(klineAnchor(record.context, newExtreme.confirm_time, '5m') as unknown as Node);
  }
  return card.card;
}

function renderVolumeCard(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const volume = sources.volume;
  const status: ConditionState = volume === null ? 'missing' : volume.satisfied ? 'met' : 'unmet';
  const statusText = volume === null
    ? CONDITION_ICON.missing
    : volume.satisfied
      ? CONDITION_ICON.met
      : '✗ 未满足（辅助，不阻断）';
  const card = evidenceCard('D4', 'D4 量能走弱', 'aux', status, statusText);
  card.body.append(create('p', 'signal-card__note', '新成交量 < 0.9 × 20 根中位数（严格小于）') as unknown as Node);
  card.body.append(create('p', 'signal-card__note', AUXILIARY_NOTE) as unknown as Node);

  if (volume === null) {
    card.body.append(create('span', 'signal-field__value signal-field__value--missing', MISSING_LABEL) as unknown as Node);
    return card.card;
  }

  const fields = create('div', 'signal-fields');
  fields.append(field('回看根数', volume.lookback_bars) as unknown as Node);
  fields.append(field('前成交量', volume.previous_volume, { mono: true }) as unknown as Node);
  fields.append(field('新成交量', volume.new_volume, { mono: true }) as unknown as Node);
  fields.append(field('20 根中位数', volume.median_20, { mono: true }) as unknown as Node);
  fields.append(field('阈值比例', volume.threshold_ratio, { mono: true }) as unknown as Node);
  fields.append(field('阈值', volume.threshold, { mono: true }) as unknown as Node);
  fields.append(field('结论', volume.satisfied ? '已满足（辅助）' : '未满足（辅助，不阻断）') as unknown as Node);
  card.body.append(fields as unknown as Node);
  return card.card;
}

function renderGradeCard(record: SignalEvidenceRecord, sources: EvidenceSources): HTMLElement {
  const signal = sources.signal;
  const grade = signal?.signal_grade ?? null;
  const card = evidenceCard(
    'D5',
    'D5 信号等级',
    'context',
    grade === null ? 'missing' : 'none',
    grade === null ? CONDITION_ICON.missing : '· 仅陈列，不作强弱',
  );

  if (grade === null) {
    card.body.append(create('span', 'signal-field__value signal-field__value--missing', MISSING_LABEL) as unknown as Node);
    return card.card;
  }

  const chips = create('div', 'signal-grade-chips');
  chips.append(create('span', 'signal-grade-chip signal-grade-chip--hard', '硬条件：MACD 背离') as unknown as Node);
  chips.append(
    create(
      'span',
      'signal-grade-chip',
      `RSI 背离${sources.rsi?.satisfied === true ? '（已满足）' : '（未满足）'}`,
    ) as unknown as Node,
  );
  chips.append(
    create(
      'span',
      'signal-grade-chip',
      `量能走弱${sources.volume?.satisfied === true ? '（已满足）' : '（未满足）'}`,
    ) as unknown as Node,
  );
  card.body.append(create('p', 'signal-card__note', `等级：${GRADE_LABELS[grade]}`) as unknown as Node);
  card.body.append(chips as unknown as Node);
  return card.card;
}

function renderEvidence(record: SignalEvidenceRecord, sources: EvidenceSources): void {
  evidenceStackElement.replaceChildren();
  if (sources.signal === null && sources.observation === null) {
    evidenceStackElement.append(create('p', 'signal-evidence-empty', NO_SIGNAL_NOTE) as unknown as Node);
    return;
  }
  evidenceStackElement.append(renderZoneCard(record, sources) as unknown as Node);
  evidenceStackElement.append(renderMacdCard(record, sources) as unknown as Node);
  evidenceStackElement.append(renderRsiCard(record, sources) as unknown as Node);
  evidenceStackElement.append(renderVolumeCard(record, sources) as unknown as Node);
  evidenceStackElement.append(renderGradeCard(record, sources) as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 原因区 R1–R6                                                                */
/* -------------------------------------------------------------------------- */

function reasonSection(reasonId: string, title: string, modifier?: string): HTMLElement {
  const section = create('section', 'reason-section');
  section.dataset.reason = reasonId;
  if (modifier !== undefined) {
    section.classList?.add(`reason-section--${modifier}`);
  }
  section.append(sectionTitle(title) as unknown as Node);
  return section;
}

function renderRejection(record: SignalEvidenceRecord): void {
  const code = record.output.rejection_reason;
  if (code === null) {
    return;
  }
  const section = reasonSection('R1', REJECTION_TITLE, 'reject');
  const descriptor = describeRejection(code);
  const head = create('div', 'signal-reject__head');
  head.append(create('span', 'signal-mono signal-reject__code', code) as unknown as Node);
  head.append(create('span', 'signal-tag', descriptor.group) as unknown as Node);
  head.append(
    create(
      'span',
      'signal-tag',
      descriptor.docQuote ? '文档原句释义' : '设计拟译',
    ) as unknown as Node,
  );
  section.append(head as unknown as Node);
  section.append(create('p', 'signal-reject__label', descriptor.label) as unknown as Node);
  if (descriptor.note !== null) {
    section.append(create('p', 'signal-card__note', descriptor.note) as unknown as Node);
  }

  const trace = record.output.rule_trace.find(line => line.startsWith(`entry_reject:${code}:`));
  if (trace !== undefined) {
    section.append(create('p', 'signal-card__note signal-mono', `关联时点（规则流水原文）：${trace}`) as unknown as Node);
  }
  reasonsElement.append(section as unknown as Node);
}

function renderInvalidation(record: SignalEvidenceRecord): void {
  const invalidation = record.output.invalidation;
  if (invalidation === null) {
    return;
  }
  const section = reasonSection('R2', INVALIDATION_TITLE, 'invalidation');
  const fields = create('div', 'signal-fields');
  fields.append(field('失效类型', describeInvalidationType(invalidation.type), { title: invalidation.type }) as unknown as Node);
  fields.append(timeField('失效时点', invalidation.time) as unknown as Node);
  fields.append(timeField('失效 bar', invalidation.bar) as unknown as Node);
  fields.append(field('根序号', invalidation.bar_index) as unknown as Node);
  section.append(fields as unknown as Node);

  const anchors = create('div', 'signal-anchors');
  anchors.append(klineAnchor(record.context, invalidation.bar, '5m') as unknown as Node);
  section.append(anchors as unknown as Node);

  if (record.output.signal !== null && record.output.state !== 'invalidated') {
    section.append(create('p', 'signal-card__note', '历史失效（属于更早的 setup）') as unknown as Node);
  }
  section.append(create('p', 'signal-card__note', INVALIDATION_NOTE) as unknown as Node);
  reasonsElement.append(section as unknown as Node);
}

function renderDecisionReasons(record: SignalEvidenceRecord): void {
  const section = reasonSection('R3', DECISION_REASONS_TITLE);
  const reasons = record.output.decision_reasons;
  if (reasons.length === 0) {
    section.append(create('p', 'signal-card__note', '无过程原因记录') as unknown as Node);
  } else {
    const chips = create('div', 'signal-reason-chips');
    for (const reason of reasons) {
      const chip = create('span', 'signal-reason-chip', describeDecisionReason(reason));
      chip.dataset.reasonCode = reason;
      chips.append(chip as unknown as Node);
    }
    section.append(chips as unknown as Node);
  }
  reasonsElement.append(section as unknown as Node);
}

function renderRuleTrace(record: SignalEvidenceRecord): void {
  const trace = record.output.rule_trace;
  const section = reasonSection('R4', RULE_TRACE_TITLE, 'trace');
  const details = create('details', 'signal-details');
  const summary = create(
    'summary',
    'signal-details__summary',
    `${RULE_TRACE_TITLE} · ${trace.length} 条`,
  );
  details.append(summary as unknown as Node);
  if (trace.length === 0) {
    details.append(create('p', 'signal-card__note', '无规则流水') as unknown as Node);
  } else {
    for (const line of trace) {
      details.append(create('p', 'signal-trace-line', line) as unknown as Node);
    }
  }
  section.append(details as unknown as Node);
  reasonsElement.append(section as unknown as Node);
}

function renderSameBar(record: SignalEvidenceRecord): void {
  const section = reasonSection('R5', SAME_BAR_TITLE, 'same-bar');
  const details = create('details', 'signal-details');
  details.append(create('summary', 'signal-details__summary', SAME_BAR_TITLE) as unknown as Node);
  details.append(
    create(
      'p',
      'signal-card__note',
      record.output.same_bar_stop_first ? '同根结算：止损优先（true）' : '同根结算：未设置止损优先（false）',
    ) as unknown as Node,
  );
  section.append(details as unknown as Node);
  reasonsElement.append(section as unknown as Node);
}

function renderNotRun(record: SignalEvidenceRecord): void {
  const reasons = record.output.not_run_reasons;
  if (reasons.length === 0) {
    return;
  }
  const section = reasonSection('R6', NOT_RUN_TITLE, 'not-run');
  for (const line of reasons) {
    section.append(create('p', 'signal-not-run__line', line) as unknown as Node);
  }
  reasonsElement.append(section as unknown as Node);
}

function renderReasons(record: SignalEvidenceRecord): void {
  reasonsElement.replaceChildren();
  renderRejection(record);
  renderInvalidation(record);
  renderDecisionReasons(record);
  renderRuleTrace(record);
  renderSameBar(record);
  renderNotRun(record);
}

/* -------------------------------------------------------------------------- */
/* 版本条                                                                      */
/* -------------------------------------------------------------------------- */

function renderVersion(record: SignalEvidenceRecord): void {
  const output = record.output;
  const freeze = deriveFreezeState(output.parameter_status);
  versionElement.replaceChildren();

  const row = create('div', 'signal-version__row');
  const fields = create('div', 'signal-version__fields');
  fields.append(field('规则版本 rule_version', output.rule_version, { mono: true }) as unknown as Node);
  fields.append(field('语义版本 semantics_version', output.semantics_version, { mono: true }) as unknown as Node);
  fields.append(field('参数快照 snapshot_id', output.snapshot_id, { mono: true }) as unknown as Node);
  fields.append(field('样本标识 sample_id', output.sample_id, { mono: true }) as unknown as Node);
  fields.append(field('记录档案 record_id', record.record_id, { mono: true }) as unknown as Node);
  row.append(fields as unknown as Node);

  const freezeBadge = badge(freeze.badge, 'freezeState', freeze.dataState);
  freezeBadge.classList?.add('signal-freeze-badge');
  row.append(freezeBadge as unknown as Node);
  versionElement.append(row as unknown as Node);
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

/** 渲染一条信号证据记录（只读，幂等；重复调用整体重建各区块）。 */
export function renderSignalEvidence(record: SignalEvidenceRecord): void {
  const sources = collectSources(record);
  renderIdentity(record, sources);
  renderFreezeBanner(record);
  renderVerdict(record);
  renderTrigger(record, sources);
  renderEvidence(record, sources);
  renderReasons(record);
  renderVersion(record);
  setSignalEvidenceStatus('ready');
}
