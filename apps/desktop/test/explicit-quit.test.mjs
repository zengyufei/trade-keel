import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppExplicitQuit, onAppBeforeQuit, resolveWindowCloseAction } from '../dist/main/explicit-quit.js';

const failureLog = 'explicit_quit：退出核对或审计失败，继续运行';
const lifecycle = ['close', 'stop:explicit_quit', 'destroy', 'quit'];

function setup({ mode = 'demo', decision = 'pending', response = 0, missingAudit = false } = {}) {
  const events = [];
  const logs = [];
  const audits = [];
  const window = {};
  const controls = {
    evidence: 'open:0',
    assess: () => ({ decision, evidence: controls.evidence }),
    dialog: () => response,
    audit: (requestId, reconcile) => audits.push({ requestId, reconcile }),
    stop: () => {},
  };
  const session = {
    mode, accountId: `acct_${mode}_local`,
    async assessDemoExit() {
      events.push('assess');
      return controls.assess();
    },
    close: () => events.push('close'),
  };
  if (!missingAudit) session.appendForceExitAudit = (...args) => {
    events.push('audit');
    controls.audit(...args);
  };
  controls.session = session;
  const clearSession = () => { controls.session = null; };
  const currentSession = () => controls.session;
  const controller = createAppExplicitQuit({
    host: { async stop(reason) { events.push(`stop:${reason}`); await controls.stop(); } },
    window,
    app: { quit: () => events.push('quit') },
    dialog: { async showMessageBox(parent, options) {
      assert.equal(parent, window);
      events.push('dialog');
      return { response: await controls.dialog(options) };
    } },
    currentSession,
    closeAllWindows: () => events.push('destroy'),
    onCommitted: () => { currentSession()?.close(); clearSession(); },
    log: message => logs.push(message),
  });
  const nativeQuit = () => onAppBeforeQuit({ preventDefault: () => events.push('prevent') }, controller, currentSession, clearSession);
  return { controller, controls, session, events, logs, audits, nativeQuit };
}

for (const response of [0, 2]) {
  test(`原生 before-quit 先拦截；答复 ${response} 留宿，会话/宿主/窗口/承接审计均未执行`, async () => {
    const { nativeQuit, controller, controls, session, events, audits } = setup({ response });
    let warning;
    controls.dialog = options => { warning = options; return response; };
    nativeQuit();
    assert.deepEqual(events, ['prevent', 'assess']);
    await controller.requestExplicitQuit();
    assert.equal(controller.isQuitRequested(), false);
    assert.equal(controls.session, session);
    assert.deepEqual(events, ['prevent', 'assess', 'dialog']);
    assert.deepEqual(audits, []);
    assert.deepEqual(warning, {
      type: 'warning',
      message: '仍要退出虚拟盘交易应用？',
      detail: '虚拟盘挂单可能在应用离线时成交，且成交后无人管理。' +
        '退出不会自动撤销挂单，也不会自动平仓。' +
        '本地模拟保护不等于交易所确认，未获交易所确认的保护在离线期间不会执行。',
      buttons: ['继续运行', '仍要退出'], defaultId: 0, cancelId: 0,
    });
    await controller.requestExplicitQuit();
    assert.deepEqual(events.slice(3), ['assess', 'dialog']);
  });
}

for (const decision of ['pending', 'unknown']) {
  test(`force ${decision}：先复查，再审计 → 关会话 → stop → destroy → quit，原生重复不重做`, async () => {
    const { controller, controls, events, audits, nativeQuit } = setup({ decision, response: 1 });
    controls.stop = () => {
      assert.equal(controls.session, null);
      assert.equal(controller.isQuitRequested(), true);
      nativeQuit();
    };
    nativeQuit();
    nativeQuit();
    await controller.requestExplicitQuit();
    nativeQuit();
    await controller.requestExplicitQuit();
    assert.deepEqual(events, ['prevent', 'assess', 'prevent', 'dialog', 'assess', 'audit', ...lifecycle]);
    assert.equal(audits.length, 1);
    assert.match(audits[0].requestId, /^explicit_quit:[\da-f-]+$/);
    assert.equal(audits[0].reconcile, decision);
  });
}

for (const [failure, expected] of [
  ['missingAudit', ['assess', 'dialog', 'assess']],
  ['audit', ['assess', 'dialog', 'assess', 'audit']],
  ['assess', ['assess']],
  ['recheck', ['assess', 'dialog', 'assess']],
  ['dialog', ['assess', 'dialog']],
]) {
  test(`实际适配器 ${failure} 失败留宿，不泄漏异常`, async () => {
    const { controller, controls, session, events, logs, audits } = setup({ response: 1, missingAudit: failure === 'missingAudit' });
    const fail = () => { throw new Error('synthetic exception marker'); };
    if (failure === 'recheck') controls.dialog = () => { controls.assess = fail; return 1; };
    else if (failure !== 'missingAudit') controls[failure] = fail;
    await controller.requestExplicitQuit();
    assert.equal(controller.isQuitRequested(), false);
    assert.equal(controls.session, session);
    assert.deepEqual(events, expected);
    assert.deepEqual(audits, []);
    assert.deepEqual(logs, failure === 'dialog' ? [] : [failureLog]);
  });
}

for (const changed of ['session', 'scope', 'recheck-session', 'recheck-scope']) {
  test(`对话后 ${changed} 变化使旧 force 作废，不审计、不退出`, async () => {
    const { controller, controls, session, events, audits } = setup();
    const replace = () => {
      if (changed.endsWith('session')) controls.session = { ...session };
      else session.accountId = 'acct_demo_other';
    };
    const priorAssess = controls.assess;
    controls.dialog = () => {
      if (changed.startsWith('recheck-')) controls.assess = () => { replace(); return priorAssess(); };
      else replace();
      return 1;
    };
    await controller.requestExplicitQuit();
    assert.equal(controller.isQuitRequested(), false);
    assert.deepEqual(events, changed.startsWith('recheck-') ? ['assess', 'dialog', 'assess'] : ['assess', 'dialog']);
    assert.deepEqual(audits, []);
  });
}

test('对话后风险事实变化（判定仍 pending）使旧 force 作废，不审计', async () => {
  const { controller, controls, session, events, audits } = setup();
  controls.dialog = () => { controls.evidence = 'open:1'; return 1; };
  await controller.requestExplicitQuit();
  assert.equal(controller.isQuitRequested(), false);
  assert.equal(controls.session, session);
  assert.deepEqual(events, ['assess', 'dialog', 'assess']);
  assert.deepEqual(audits, []);
});

for (const mode of ['live', 'sandbox', null]) {
  test(`非 demo（${mode ?? '无会话'}）正常退出且幂等`, async () => {
    const { controller, controls, events, nativeQuit } = setup({ mode });
    if (!mode) controls.session = null;
    nativeQuit();
    await controller.requestExplicitQuit();
    nativeQuit();
    await controller.requestExplicitQuit();
    assert.deepEqual(events, ['prevent', ...(mode ? lifecycle : lifecycle.slice(1))]);
  });
}

test('已承诺退出后，停止宿主失败不妨碍退出', async () => {
  const { controller, controls, events, logs } = setup({ mode: 'sandbox' });
  controls.stop = () => { throw new Error('synthetic exception marker'); };
  await controller.requestExplicitQuit();
  assert.deepEqual(events, lifecycle);
  assert.ok(logs.every(log => !log.includes('synthetic exception marker')));
});

test('关闭窗口：承诺退出前隐藏，承诺后才允许关闭', () => {
  assert.equal(resolveWindowCloseAction({ quitting: false }), 'hide');
  assert.equal(resolveWindowCloseAction({ quitting: true }), 'allow-quit');
});
