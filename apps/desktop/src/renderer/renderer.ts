/**
 * 渲染进程：只读宿主快照（service_state / host_state），不持有凭证或文件句柄。
 */

import type { HostSnapshot, HostState, ServiceSnapshot, ServiceState } from '../host/types';
import type { TradeKeelHostApi } from '../preload/host-api';
import type {
  TradeIntentRequest,
  TradeOrderView,
  TradeSnapshot,
} from '../trade/trade-ipc-contract';
import type { TradePositionView } from '../trade/trade-ipc-contract';
import type { TradeProtectionSourceView } from '../trade/trade-ipc-contract';
import type { SignalEvidenceRecord } from '../trade/signal-evidence-contract';
import { renderSignalEvidence, setSignalEvidenceStatus } from './signal-evidence';
import type { TimeGateWriter } from './time-gate-api';
import { resolveTimeGateWriter } from './time-gate-api';
import {
  deriveTimeGateState,
  extractTimeGateErrorCode,
  TIME_GATE_CANCEL_NOTE,
  TIME_GATE_REDUCE_NOTE,
  TIME_GATE_RISK_ENTRY_BLOCKED_NOTE,
} from './time-gate-contract';
import { setAttr } from './time-gate-dom';
import { renderTimeGatePanel } from './time-gate-panel';
import { renderLiveHealthPanel } from './live-health-panel';

declare global {
  interface Window {
    tradeKeelHost?: TradeKeelHostApi;
  }
}

const HOST_STATE_NOTE: Readonly<Record<HostState, string>> = {
  starting: '正在按依赖拓扑序启动各 host_service',
  ready: '全部 host_service 就绪',
  degraded: '必需 host_service 全部就绪；存在未就绪的可选服务',
  not_ready: '存在未就绪的必需 host_service，宿主未就绪',
  stopping: '正在按启动的严格反向顺序停止',
  stopped: '宿主已停止',
};

const SERVICE_STATE_TEXT: Readonly<Record<ServiceState, string>> = {
  starting: '启动中',
  ready: '就绪',
  failed: '启动失败',
  skipped: '已隔离（跳过）',
  stopped: '已停止',
};

function requireElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`缺少界面元素 #${id}`);
  }
  return element as T;
}

const hostStateBadge = requireElement<HTMLSpanElement>('host-state-badge');
const hostStateNote = requireElement<HTMLSpanElement>('host-state-note');
const startupError = requireElement<HTMLParagraphElement>('startup-error');
const serviceList = requireElement<HTMLUListElement>('service-list');
const serviceEmpty = requireElement<HTMLParagraphElement>('service-empty');
const snapshotMeta = requireElement<HTMLSpanElement>('snapshot-meta');
const launchAtLoginToggle = requireElement<HTMLInputElement>('launch-at-login');
const hideWindowButton = requireElement<HTMLButtonElement>('hide-window');
const explicitQuitButton = requireElement<HTMLButtonElement>('explicit-quit');
const actionMessage = requireElement<HTMLParagraphElement>('action-message');

const modeBanner = requireElement<HTMLDivElement>('mode-banner');
const modeBannerLabel = requireElement<HTMLSpanElement>('mode-banner-label');
const modeBannerAccount = requireElement<HTMLSpanElement>('mode-banner-account');
const modeBannerNamespace = requireElement<HTMLSpanElement>('mode-banner-namespace');
const modeBannerConnection = requireElement<HTMLSpanElement>('mode-banner-connection');
const modeBannerExecution = requireElement<HTMLSpanElement>('mode-banner-execution');
const tradeUpdated = requireElement<HTMLSpanElement>('trade-updated');
const tradeConsistency = requireElement<HTMLSpanElement>('trade-consistency');
const positionList = requireElement<HTMLUListElement>('position-list');
const positionEmpty = requireElement<HTMLParagraphElement>('position-empty');
const orderList = requireElement<HTMLUListElement>('order-list');
const orderEmpty = requireElement<HTMLParagraphElement>('order-empty');
const budgetMargin = requireElement<HTMLSpanElement>('budget-margin');
const budgetRealizedPnl = requireElement<HTMLSpanElement>('budget-realized-pnl');
const budgetLedger = requireElement<HTMLSpanElement>('budget-ledger');
const budgetHalt = requireElement<HTMLSpanElement>('budget-halt');
const manualNotice = requireElement<HTMLParagraphElement>('manual-notice');
const manualInst = requireElement<HTMLInputElement>('manual-inst');
const manualSide = requireElement<HTMLInputElement>('manual-side');
const manualOrderType = requireElement<HTMLInputElement>('manual-order-type');
const manualPrice = requireElement<HTMLInputElement>('manual-price');
const manualQuantity = requireElement<HTMLInputElement>('manual-quantity');
const manualSubmit = requireElement<HTMLButtonElement>('manual-submit');
const manualTimeGateNote = requireElement<HTMLParagraphElement>('manual-time-gate-note');
const positionTimeGateNote = requireElement<HTMLParagraphElement>('position-time-gate-note');
const orderTimeGateNote = requireElement<HTMLParagraphElement>('order-time-gate-note');
const tradeRefresh = requireElement<HTMLButtonElement>('trade-refresh');
const tradeMessage = requireElement<HTMLParagraphElement>('trade-message');

const liveHealthPanelElement = requireElement<HTMLElement>('live-health-panel');
const liveHealthRefresh = requireElement<HTMLButtonElement>('live-health-refresh');

/** 最近一次交易快照；模式与账户以它为准（渲染进程不持有自己的会话）。 */
let currentTrade: TradeSnapshot | null = null;
let hostApi: TradeKeelHostApi | null = null;
/** 时间禁入写能力（宿主未提供时按不可用降级，入口禁用并给说明）。 */
let timeGateWriter: TimeGateWriter | null = null;
/** 健康面板首载是否已触发（三个触发点：首载 / 点击 / 可见性，无轮询）。 */
let liveHealthStarted = false;
/** 健康读取是否在途：读取中忽略重复触发（刷新按钮同时被禁用）。 */
let liveHealthInFlight = false;

function renderService(service: ServiceSnapshot): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'service';
  item.dataset.serviceId = service.id;
  item.dataset.serviceState = service.service_state;

  const head = document.createElement('div');
  head.className = 'service__head';

  const titleWrap = document.createElement('div');
  const title = document.createElement('span');
  title.className = 'service__title';
  title.textContent = service.title;
  const id = document.createElement('span');
  id.className = 'service__id';
  id.textContent = service.id;
  titleWrap.append(title, id);

  const tags = document.createElement('div');
  tags.className = 'service__tags';
  const level = document.createElement('span');
  level.className = service.required ? 'tag tag--required' : 'tag';
  level.textContent = service.required ? 'required' : 'optional';
  const stateBadge = document.createElement('span');
  stateBadge.className = 'badge';
  stateBadge.dataset.state = service.service_state;
  stateBadge.textContent = service.service_state;
  const stateText = document.createElement('span');
  stateText.className = 'meta';
  stateText.textContent = SERVICE_STATE_TEXT[service.service_state];
  tags.append(level, stateBadge, stateText);

  head.append(titleWrap, tags);
  item.append(head);

  const deps = document.createElement('p');
  deps.className = 'service__deps';
  deps.textContent =
    service.depends_on.length > 0 ? `依赖：${service.depends_on.join('、')}` : '依赖：无';
  item.append(deps);

  if (service.reason) {
    const reason = document.createElement('p');
    const failed = service.service_state === 'failed' || service.service_state === 'skipped';
    reason.className = failed ? 'service__reason' : 'service__reason service__reason--neutral';
    reason.textContent = service.reason_code ? `${service.reason_code}：${service.reason}` : service.reason;
    item.append(reason);
  }

  return item;
}

function renderSnapshot(snapshot: HostSnapshot): void {
  hostStateBadge.dataset.state = snapshot.host_state;
  hostStateBadge.textContent = snapshot.host_state;
  hostStateNote.textContent = HOST_STATE_NOTE[snapshot.host_state];
  snapshotMeta.textContent = `快照 #${snapshot.sequence} · ${snapshot.updated_at}`;

  if (snapshot.startup_error) {
    startupError.hidden = false;
    startupError.textContent = `宿主配置错误（${snapshot.startup_error.code}）：${snapshot.startup_error.message}`;
  } else {
    startupError.hidden = true;
    startupError.textContent = '';
  }

  serviceEmpty.hidden = snapshot.services.length > 0;
  serviceList.replaceChildren(...snapshot.services.map(renderService));
}

function setActionMessage(message: string): void {
  actionMessage.textContent = message;
}

function setTradeMessage(message: string): void {
  tradeMessage.textContent = message;
}

function renderModeBanner(snapshot: TradeSnapshot): void {
  modeBanner.dataset.mode = snapshot.mode;
  modeBannerLabel.textContent = `${snapshot.mode_label}（${snapshot.mode}）`;
  modeBannerAccount.textContent = `账户：${snapshot.account_display_name}`;
  modeBannerNamespace.textContent = `命名空间：${snapshot.namespace}`;
  modeBannerConnection.textContent = `连接：${snapshot.connection_label}`;
  modeBannerExecution.textContent = snapshot.execution_label;
}

/**
 * 逐来源明细分区（#200 遗留二 · 契约 v1.2 §2 第 4 条）。
 *
 * **只在字段存在时渲染**：领域层只有在同一持仓的 `active` 保护行出现多个不同
 * 实际来源时才给出 `protection_sources`；字段不存在（单来源、无 `active` 保护）
 * 时这里不产出任何分区或标题，单来源仓的可见结构与文案与 #62 冻结版逐字一致。
 *
 * 混合来源时整仓层面不出任何来源的确认结论（整仓不渲染「保护状态」条目，也
 * 不渲染整仓详情段落），确认与否只由分区内各来源项自己说明：只有 `exchange`
 * 项可显示交易所确认，本地来源保留「未获交易所确认」的否定表述，未知来源按
 * 字段原样显示（不得显示为安全）。
 *
 * 文案一律取字段里的 `label` / `detail`：渲染侧不另做三态映射，也不复制
 * 中文文案常量。
 */
function renderProtectionSources(
  sources: readonly TradeProtectionSourceView[],
): HTMLDivElement {
  const section = document.createElement('div');
  section.className = 'position__protection-sources';
  section.dataset.protectionSourceCount = String(sources.length);

  const title = document.createElement('span');
  title.className = 'position__protection-sources__title';
  title.textContent = '保护来源明细';
  section.append(title);

  for (const source of sources) {
    const entry = document.createElement('span');
    entry.className = 'position__protection-source';
    entry.dataset.protectionSource = source.source;
    entry.dataset.protectionStatus = source.status;
    entry.textContent = `${source.source}：${source.label} · ${source.detail}`;
    section.append(entry);
  }

  return section;
}

function renderPositionRow(row: TradePositionView, executable: boolean): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'position';
  item.dataset.positionId = row.position_id;
  // 取舍说明（契约 v1.2 §2 第 4 条）：`data-protection-status` 继续透传领域层的
  // `protection_status` 原值（契约明确 `protection_status` 语义不动，#62 冻结版已有
  // 该属性）。混合来源时**只是不把整仓结论渲染成可见文案**，不改写、不删除该属性，
  // 也不在渲染层另做三态映射或自造「混合」之类的状态词。
  item.dataset.protectionStatus = row.protection_status;
  item.dataset.strategyKnown = String(row.strategy_known);

  const head = document.createElement('div');
  head.className = 'position__head';
  const title = document.createElement('span');
  title.className = 'position__title';
  title.textContent = `${row.inst_id} · ${row.direction === 'long' ? '多' : '空'} ${row.quantity}`;
  const state = document.createElement('span');
  state.className = 'badge';
  state.dataset.state = row.state;
  state.textContent = row.state;
  head.append(title, state);

  // 逐来源明细：字段不存在（单来源 / 无 active 保护）时不新增分区与标题。
  const sources = row.protection_sources;
  const mixedSources = sources !== undefined && sources.length > 0;

  const facts = document.createElement('div');
  facts.className = 'position__facts';
  const entries: (readonly [string, string])[] = [
    ['来源', row.source_label],
    ['策略归属', row.strategy_label],
    ['自动管理', row.auto_managed_label],
  ];
  // 混合来源时整仓层面不出任何来源的确认结论：省略「保护状态」条目，
  // 只呈现「保护来源明细」分区。其余 facts 的内容与顺序不变。
  if (!mixedSources) {
    entries.push(['保护状态', row.protection_label]);
  }
  entries.push(['资金占用', row.margin], ['均价', row.average_entry_price]);
  for (const [label, value] of entries) {
    const fact = document.createElement('span');
    fact.className = 'fact';
    fact.textContent = `${label}：${value}`;
    facts.append(fact);
  }

  item.append(head, facts);

  if (sources !== undefined && sources.length > 0) {
    // 混合来源：整仓不呈现任何来源的确认结论（无整仓详情段落），
    // 确认与否只由分区内各来源项自己说明。
    item.append(renderProtectionSources(sources));
  } else {
    // 单来源 / 无 active 保护：整仓详情段落与 #62 冻结版逐字一致。
    const detail = document.createElement('p');
    detail.className = 'position__detail';
    detail.textContent = row.protection_detail;
    item.append(detail);
  }

  if (executable && row.state !== 'closed') {
    const actions = document.createElement('div');
    actions.className = 'position__actions';
    const half = document.createElement('button');
    half.type = 'button';
    half.textContent = '减半';
    half.addEventListener('click', () => {
      void closePosition(row.position_id, '0.5');
    });
    const full = document.createElement('button');
    full.type = 'button';
    full.textContent = '全平';
    full.addEventListener('click', () => {
      void closePosition(row.position_id, undefined);
    });
    actions.append(half, full);
    item.append(actions);
  }

  return item;
}

function renderOrderRow(order: TradeOrderView, executable: boolean): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'order';
  item.dataset.clientOrderId = order.client_order_id;
  item.dataset.orderState = order.state;

  const head = document.createElement('div');
  head.className = 'order__head';
  const title = document.createElement('span');
  title.className = 'order__title';
  title.textContent = `${order.inst_id} ${order.side} ${order.order_type} · 委托 ${order.quantity}`;
  const state = document.createElement('span');
  state.className = 'badge';
  state.dataset.state = order.state;
  state.textContent = order.state;
  head.append(title, state);

  const facts = document.createElement('div');
  facts.className = 'order__facts';
  const entries: readonly (readonly [string, string])[] = [
    ['成交', order.filled_quantity],
    ['均价', order.average_price ?? '—'],
    ['限价', order.price ?? '—'],
    ['手续费', order.fee_total],
    ['意图', order.client_intent_id],
  ];
  for (const [label, value] of entries) {
    const fact = document.createElement('span');
    fact.className = 'fact';
    fact.textContent = `${label}：${value}`;
    facts.append(fact);
  }
  item.append(head, facts);

  if (executable && order.cancelable) {
    const actions = document.createElement('div');
    actions.className = 'order__actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '撤单';
    cancel.addEventListener('click', () => {
      void cancelIntent(order.client_intent_id);
    });
    actions.append(cancel);
    item.append(actions);
  }

  return item;
}

/**
 * 渲染交易快照。
 *
 * 列表一律整体重建（`replaceChildren`）：切换模式后重新读到的快照里没有上一模式的
 * 行，上一模式的委托与持仓就不会残留（REQ-T2-19）。
 */
function renderTradeSnapshot(snapshot: TradeSnapshot): void {
  currentTrade = snapshot;
  renderModeBanner(snapshot);
  tradeUpdated.textContent = `${snapshot.namespace} · ${snapshot.updated_at}`;
  tradeConsistency.textContent = snapshot.consistency_ok
    ? '账本与持仓一致'
    : `账本不一致：${snapshot.consistency_issues.join('；')}`;

  budgetMargin.textContent = `资金占用：${snapshot.budget.reserved_margin}`;
  budgetRealizedPnl.textContent = `已实现盈亏：${snapshot.budget.realized_pnl}`;
  budgetLedger.textContent = `账本条目：${snapshot.ledger_entry_count}`;
  budgetHalt.textContent = snapshot.halted ? `停机：${snapshot.halt_flags}` : '未停机';

  positionEmpty.hidden = snapshot.positions.length > 0;
  positionList.replaceChildren(
    ...snapshot.positions.map(row => renderPositionRow(row, snapshot.executable)),
  );

  orderEmpty.hidden = snapshot.orders.length > 0;
  orderList.replaceChildren(...snapshot.orders.map(row => renderOrderRow(row, snapshot.executable)));

  manualNotice.textContent = snapshot.executable
    ? '沙盘：本地模拟撮合，不产生任何交易所写请求。'
    : `${snapshot.mode_label}：本阶段仅展示，下单 / 撤单 / 平仓入口不可用。`;

  renderTimeGate(snapshot);
  startLiveHealthOnce();
}

/**
 * 时间禁入状态区（#188 / REQ-T2-05 · 切片 B）。
 *
 * - 只消费快照里的时间禁入只读视图，界面不判定窗口、不做时间推算。
 * - `blocked` 为真时禁用新增风险入口（提交委托 / 手动模拟下单 / 策略入场），
 *   禁用原因是一句固定文案；减仓 / 平仓 / 撤单入口不因此禁用。
 * - 降级（快照缺字段 / 时钟不可信 / 字段矛盾）按 fail closed 保留阻断。
 */
function renderTimeGate(snapshot: TradeSnapshot): void {
  const gate = snapshot.time_gate ?? null;
  renderTimeGatePanel({ loadState: 'ready', gate, writer: timeGateWriter });

  const state = deriveTimeGateState(gate);
  const riskBlocked = state.frozen;

  manualSubmit.disabled = !snapshot.executable || riskBlocked;
  if (riskBlocked) {
    manualTimeGateNote.hidden = false;
    manualTimeGateNote.textContent = TIME_GATE_RISK_ENTRY_BLOCKED_NOTE;
    setAttr(manualSubmit, 'aria-describedby', 'manual-time-gate-note');
  } else {
    manualTimeGateNote.hidden = true;
    manualTimeGateNote.textContent = '';
    setAttr(manualSubmit, 'aria-describedby', '');
  }

  // 减仓 / 平仓 / 撤单不受时间禁入影响：旁注常显。
  positionTimeGateNote.hidden = false;
  positionTimeGateNote.textContent = TIME_GATE_REDUCE_NOTE;
  orderTimeGateNote.hidden = false;
  orderTimeGateNote.textContent = TIME_GATE_CANCEL_NOTE;
}

async function refreshTradeSnapshot(attempts = 4): Promise<void> {
  const api = hostApi;
  if (!api) {
    return;
  }
  try {
    renderTradeSnapshot(await api.getTradeSnapshot());
  } catch (error) {
    if (attempts > 1) {
      // 会话在宿主启动完成后才就绪：主进程会先回稳定错误码，这里重试几次。
      setTimeout(() => {
        void refreshTradeSnapshot(attempts - 1);
      }, 300);
      return;
    }
    setTradeMessage(`读取交易快照失败：${String(error)}`);
    renderTimeGatePanel({
      loadState: 'error',
      errorCode: extractTimeGateErrorCode(error),
      onRetry: () => {
        void refreshTradeSnapshot();
      },
      writer: timeGateWriter,
    });
    startLiveHealthOnce();
  }
}

async function submitManualOrder(): Promise<void> {
  const api = hostApi;
  const snapshot = currentTrade;
  if (!api || !snapshot) {
    setTradeMessage('交易快照未就绪，暂不能下单。');
    return;
  }
  const orderType = manualOrderType.value === 'market' ? 'market' : 'limit';
  const base = {
    mode: snapshot.mode,
    account_id: snapshot.account_id,
    inst_id: manualInst.value,
    side: manualSide.value === 'sell' ? ('sell' as const) : ('buy' as const),
    order_type: orderType as 'limit' | 'market',
    quantity: manualQuantity.value,
  };
  const request: TradeIntentRequest =
    orderType === 'limit' ? { ...base, limit_price: manualPrice.value } : base;
  try {
    const result = await api.submitTradeIntent(request);
    setTradeMessage(`${result.message}（意图 ${result.client_intent_id}）`);
    await refreshTradeSnapshot();
  } catch (error) {
    setTradeMessage(`提交委托失败：${String(error)}`);
  }
}

async function cancelIntent(clientIntentId: string): Promise<void> {
  const api = hostApi;
  if (!api) {
    return;
  }
  try {
    const result = await api.cancelTradeIntent({ client_intent_id: clientIntentId });
    setTradeMessage(result.message);
    await refreshTradeSnapshot();
  } catch (error) {
    setTradeMessage(`撤单失败：${String(error)}`);
  }
}

async function closePosition(positionId: string, fraction: string | undefined): Promise<void> {
  const api = hostApi;
  if (!api) {
    return;
  }
  try {
    const result = await api.closeTradePosition(
      fraction === undefined
        ? { position_id: positionId }
        : { position_id: positionId, fraction },
    );
    setTradeMessage(result.message);
    await refreshTradeSnapshot();
  } catch (error) {
    setTradeMessage(`平仓失败：${String(error)}`);
  }
}

/**
 * 只读信号证据：`bootstrap()` 调用一次；失败或空载荷只渲染错误态，
 * 由用户点「重试」再读一次。不订阅推送、不随交易快照刷新、不做任何写操作。
 */
function isSignalEvidenceRecord(value: unknown): value is SignalEvidenceRecord {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { record_id?: unknown; output?: unknown };
  return typeof candidate.record_id === 'string' &&
    candidate.output !== null && typeof candidate.output === 'object';
}

function describeSignalEvidenceError(error: unknown): string {
  const text = String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function loadSignalEvidence(): void {
  const api = hostApi;
  if (!api) {
    setSignalEvidenceStatus('error', '信号记录读取失败：宿主桥未就绪', () => loadSignalEvidence());
    return;
  }
  setSignalEvidenceStatus('loading');
  void api
    .getSignalEvidence()
    .then(record => {
      if (!isSignalEvidenceRecord(record)) {
        setSignalEvidenceStatus('error', '信号记录读取失败：返回载荷无效', () => loadSignalEvidence());
        return;
      }
      renderSignalEvidence(record);
    })
    .catch((error: unknown) => {
      setSignalEvidenceStatus(
        'error',
        `信号记录读取失败：${describeSignalEvidenceError(error)}`,
        () => loadSignalEvidence(),
      );
    });
}

/* -------------------------------------------------------------------------- */
/* 连接与同步健康面板接线（#66 / REQ-T7-03 · 切片 B；#68 切片 B 增量）        */
/*                                                                            */
/* 四个触发点：首载（首次交易快照就绪后一次）/ 点击刷新 / 可见性 / 窗口聚焦；  */
/* 窗口聚焦用于休眠唤醒后重拉（#68 / REQ-T7-05），与可见性同在既有读取路径。   */
/* 无轮询、无订阅推送、无新增通道。`mode` 只取页面上已显示的既有快照模式状态。 */
/* -------------------------------------------------------------------------- */

/** 失败态读取时刻（C-5：本机时钟，按 UTC 呈现；秒级，交给面板统一标注）。 */
function currentUtcSecond(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 只允许通道的稳定码：`ipc_bad_args` 原样，其余一律归一到 `ipc_internal`。 */
function healthFailureCode(error: unknown): 'ipc_internal' | 'ipc_bad_args' {
  return extractTimeGateErrorCode(error) === 'ipc_bad_args' ? 'ipc_bad_args' : 'ipc_internal';
}

/**
 * 拉取一次健康视图（只读）。
 *
 * - 读取中先渲染 loading（同帧清空旧值、按钮禁用）；在途忽略重复触发。
 * - 失败进入 M-10 / M-11 / M-12：`mode` 来自当前已显示的既有快照模式。
 * - 宿主若未提供 `getLiveHealth`（旧替身 / 桥缺失），按固定失败态处理，不伪造 healthy。
 */
function loadLiveHealth(): void {
  const api = hostApi;
  if (api === null) {
    return;
  }
  if (liveHealthInFlight) {
    return;
  }
  const mode = currentTrade?.mode ?? null;
  if (typeof api.getLiveHealth !== 'function') {
    renderLiveHealthPanel({
      kind: 'failure',
      code: 'ipc_internal',
      read_at: currentUtcSecond(),
      mode,
    });
    return;
  }

  liveHealthInFlight = true;
  renderLiveHealthPanel({ kind: 'loading' });

  let pending: Promise<Awaited<ReturnType<TradeKeelHostApi['getLiveHealth']>>>;
  try {
    pending = api.getLiveHealth();
  } catch {
    liveHealthInFlight = false;
    renderLiveHealthPanel({
      kind: 'failure',
      code: 'ipc_internal',
      read_at: currentUtcSecond(),
      mode,
    });
    return;
  }

  void pending
    .then(view => {
      renderLiveHealthPanel({ kind: 'view', view });
    })
    .catch((error: unknown) => {
      renderLiveHealthPanel({
        kind: 'failure',
        code: healthFailureCode(error),
        read_at: currentUtcSecond(),
        mode,
      });
    })
    .finally(() => {
      liveHealthInFlight = false;
    });
}

/** 首载：首次交易快照渲染完成（或首次读取最终失败）后只触发一次。 */
function startLiveHealthOnce(): void {
  if (liveHealthStarted) {
    return;
  }
  liveHealthStarted = true;
  loadLiveHealth();
}

/**
 * 可见性 / 聚焦触发：页面 / 窗口由不可见变可见、以及窗口重新获得焦点时再拉一次
 * （后者覆盖休眠唤醒，见 #68 / REQ-T7-05）；有 `IntersectionObserver` 时同时监听
 * 面板再次进入视口。三者都不是轮询，也不订阅任何后端推送。
 */
function installLiveHealthVisibilityTrigger(): void {
  const doc = document as unknown as {
    addEventListener?: (type: string, listener: () => void) => void;
    visibilityState?: string;
  };
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible') {
        loadLiveHealth();
      }
    });
  }

  // 唤醒后窗口取得焦点即重拉（#68 切片 B）：复用既有读取路径与既有在途去重，
  // 不新增通道、不新增轮询、不新增新状态机。
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => {
      loadLiveHealth();
    });
  }

  if (typeof window.IntersectionObserver !== 'function') {
    return;
  }
  let wasVisible = true;
  const observer = new window.IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting && !wasVisible) {
        wasVisible = true;
        loadLiveHealth();
      } else if (!entry.isIntersecting) {
        wasVisible = false;
      }
    }
  });
  observer.observe(liveHealthPanelElement);
}

function bootstrap(): void {
  const api = window.tradeKeelHost;
  if (!api) {
    hostStateNote.textContent = '渲染进程未获得宿主桥（tradeKeelHost 缺失），无法读取宿主状态。';
    setSignalEvidenceStatus('error', '信号记录读取失败：宿主桥缺失');
    renderTimeGatePanel({ loadState: 'error', errorCode: 'ipc_internal', writer: null });
    renderLiveHealthPanel({
      kind: 'failure',
      code: 'ipc_internal',
      read_at: currentUtcSecond(),
      mode: null,
    });
    return;
  }
  hostApi = api;
  timeGateWriter = resolveTimeGateWriter(api);
  renderTimeGatePanel({ loadState: 'loading', writer: timeGateWriter });
  renderLiveHealthPanel({ kind: 'loading' });

  loadSignalEvidence();
  installLiveHealthVisibilityTrigger();

  api.onSnapshot(renderSnapshot);
  void api
    .getSnapshot()
    .then(renderSnapshot)
    .catch((error: unknown) => {
      setActionMessage(`读取宿主快照失败：${String(error)}`);
    });

  void api
    .getLaunchAtLogin()
    .then(enabled => {
      launchAtLoginToggle.checked = enabled;
    })
    .catch((error: unknown) => {
      setActionMessage(`读取 launch_at_login 失败：${String(error)}`);
    });

  launchAtLoginToggle.addEventListener('change', () => {
    const requested = launchAtLoginToggle.checked;
    void api
      .setLaunchAtLogin(requested)
      .then(applied => {
        launchAtLoginToggle.checked = applied;
        setActionMessage(applied ? '已开启登录启动。' : '已关闭登录启动。');
      })
      .catch((error: unknown) => {
        launchAtLoginToggle.checked = !requested;
        setActionMessage(`设置 launch_at_login 失败：${String(error)}`);
      });
  });

  hideWindowButton.addEventListener('click', () => {
    api.hideWindow();
  });

  explicitQuitButton.addEventListener('click', () => {
    api.requestExplicitQuit();
  });

  manualSubmit.addEventListener('click', () => {
    void submitManualOrder();
  });

  tradeRefresh.addEventListener('click', () => {
    void refreshTradeSnapshot();
  });

  liveHealthRefresh.addEventListener('click', () => {
    loadLiveHealth();
  });

  void refreshTradeSnapshot();
}

bootstrap();
