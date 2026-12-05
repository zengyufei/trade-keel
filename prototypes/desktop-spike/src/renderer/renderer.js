'use strict';

const state = {};
const seen = new Set();

function text(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value === undefined || value === null ? '—' : String(value);
}

function handleEvent(event) {
  const key = `${event.type}:${String(event.stage ?? '')}:${String(event.hostPid ?? '')}`;
  if (event.type === 'ws') {
    const wsKey = `${key}:${String(event.messages ?? '')}:${String(event.connected)}`;
    if (seen.has(wsKey)) return;
    seen.add(wsKey);
  } else {
    if (seen.has(key)) return;
    seen.add(key);
  }

  if (event.type === 'config') {
    state.config = event;
    text('cfgLoaded', event.loaded ? '是' : '否');
    text('cfgMarker', event.markerMatch ? '匹配' : '不匹配');
    text('cfgPath', event.directory ?? '—');
    text('cfgCwd', event.cwd ?? '—');
  } else if (event.type === 'sqlite') {
    state.sqlite = event;
    text('dbRows', event.rows);
    text('dbFile', event.dbFile ?? '—');
    text('dbLeak', event.envLeaked ? '发现泄漏' : '未发现');
  } else if (event.type === 'ws') {
    state.ws = event;
    text('wsState', event.connected ? '已连接（经代理）' : '未连接');
    text('wsProxy', event.proxy ?? '—');
    text('wsMessages', event.messages ?? 0);
    if (event.message) text('wsLast', event.message);
    if (event.error) text('wsLast', event.error);
  } else if (event.type === 'ready') {
    text('hostPid', event.hostPid ?? '—');
    text('hostCwd', event.hostCwd ?? '—');
  } else if (event.type === 'ws-lifecycle' || event.type === 'ws-error') {
    state.lifecycle = event;
    text('wsEvent', event.type === 'ws-error' ? `ws-error: ${String(event.error ?? '')}` : String(event.event ?? ''));
    text('wsEventAt', event.at ? new Date(Number(event.at)).toISOString() : '—');
  } else if (event.type === 'host-exit') {
    text('hostState', `已退出 (code=${String(event.code)}, signal=${String(event.signal)})`);
  } else if (event.type === 'stopped') {
    text('hostState', '已退出');
  }
}

async function boot() {
  const snapshot = await window.spike.snapshot();
  text('version', `${snapshot.appVersion} · Electron ${snapshot.electron} · Node ${snapshot.node}`);
  for (const event of snapshot.events) handleEvent(event);
  window.spike.onEvent(handleEvent);
  document.getElementById('quit')?.addEventListener('click', () => {
    void window.spike.quit();
  });
}

void boot();
