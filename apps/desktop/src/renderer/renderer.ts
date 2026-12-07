/**
 * 渲染进程：只读宿主快照（service_state / host_state），不持有凭证或文件句柄。
 */

import type { HostSnapshot, HostState, ServiceSnapshot, ServiceState } from '../host/types';
import type { TradeKeelHostApi } from '../preload/host-api';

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

function bootstrap(): void {
  const api = window.tradeKeelHost;
  if (!api) {
    hostStateNote.textContent = '渲染进程未获得宿主桥（tradeKeelHost 缺失），无法读取宿主状态。';
    return;
  }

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
}

bootstrap();
