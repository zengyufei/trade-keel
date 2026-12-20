/**
 * 虚拟盘风险退出二次确认适配器（#63 / REQ-T6-05）。
 *
 * 说明：本文件只覆盖注入替身（showWarning）的对话回调边界，
 * 未做 macOS 实机验证（真实 Electron 弹窗行为由主进程接线后另行验收）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEMO_EXIT_WARNING_BUTTONS,
  DEMO_EXIT_WARNING_DETAIL,
  DEMO_EXIT_WARNING_MESSAGE,
  DEMO_EXIT_WARNING_OPTIONS,
  confirmDemoRiskExit,
} from '../dist/main/demo-exit-confirmation.js';

/** 固定文案的逐字期望值（测试内联一份，避免只跟实现自证）。 */
const EXPECTED_MESSAGE = '仍要退出虚拟盘交易应用？';
const EXPECTED_DETAIL =
  '虚拟盘挂单可能在应用离线时成交，且成交后无人管理。' +
  '退出不会自动撤销挂单，也不会自动平仓。' +
  '本地模拟保护不等于交易所确认，未获交易所确认的保护在离线期间不会执行。';
const EXPECTED_BUTTONS = ['继续运行', '仍要退出'];

/** 记录注入回调收到的 options，并返回预设结果。 */
function createWarningSpy(result) {
  const calls = [];
  const showWarning = async options => {
    calls.push(options);
    if (typeof result === 'function') {
      return result(options);
    }
    return result;
  };
  return { calls, showWarning };
}

test('固定文案与按钮选项：逐字断言警告框文案与两个按钮', async () => {
  const spy = createWarningSpy({ response: 0 });
  await confirmDemoRiskExit(spy.showWarning);

  assert.equal(spy.calls.length, 1);
  const options = spy.calls[0];

  assert.equal(options.type, 'warning');
  assert.equal(options.message, EXPECTED_MESSAGE);
  assert.equal(options.message, DEMO_EXIT_WARNING_MESSAGE);
  assert.equal(options.detail, EXPECTED_DETAIL);
  assert.equal(options.detail, DEMO_EXIT_WARNING_DETAIL);
  assert.deepEqual([...options.buttons], EXPECTED_BUTTONS);
  assert.deepEqual([...DEMO_EXIT_WARNING_BUTTONS], EXPECTED_BUTTONS);
});

test('固定文案明确三点风险，且不把本地模拟保护说成交易所已确认', async () => {
  const spy = createWarningSpy({ response: 0 });
  await confirmDemoRiskExit(spy.showWarning);
  const detail = spy.calls[0].detail;

  // 1. 虚拟盘挂单可能在应用离线时成交、无人管理
  assert.ok(detail.includes('虚拟盘挂单可能在应用离线时成交'), '必须说明离线期间可能成交');
  assert.ok(detail.includes('无人管理'), '必须说明成交后无人管理');

  // 2. 退出不会自动撤销挂单或平仓
  assert.ok(detail.includes('退出不会自动撤销挂单'), '必须说明退出不会自动撤单');
  assert.ok(detail.includes('也不会自动平仓'), '必须说明退出不会自动平仓');

  // 3. 本地模拟保护不等于交易所确认
  assert.ok(detail.includes('本地模拟保护不等于交易所确认'), '必须区分模拟保护与交易所确认');
  assert.ok(!detail.includes('交易所已确认'), '不得把本地模拟保护说成交易所已确认');
  assert.ok(!detail.includes('已获交易所确认'), '不得把本地模拟保护说成已获交易所确认');
});

test('默认项与取消项都是「继续运行」（defaultId = cancelId = 0）', async () => {
  const spy = createWarningSpy({ response: 0 });
  await confirmDemoRiskExit(spy.showWarning);

  const options = spy.calls[0];
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 0);
  assert.equal(options.buttons[options.defaultId], '继续运行');
  assert.equal(options.buttons[options.cancelId], '继续运行');
});

test('响应映射：response === 1 返回 force，response === 0 返回 stay', async () => {
  const force = await confirmDemoRiskExit(async () => ({ response: 1 }));
  assert.equal(force, 'force');

  const stay = await confirmDemoRiskExit(async () => ({ response: 0 }));
  assert.equal(stay, 'stay');
});

test('取消 / Esc / 关闭对话框：一律 stay', async () => {
  // Electron 中取消、Esc、关闭对话框都落在 cancelId（0）上。
  const cancel = await confirmDemoRiskExit(async () => ({ response: 0 }));
  assert.equal(cancel, 'stay');
});

test('响应映射：其它数字（2、3、-1、99、1.5）一律 stay', async () => {
  for (const response of [2, 3, -1, 99, 1.5]) {
    const outcome = await confirmDemoRiskExit(async () => ({ response }));
    assert.equal(outcome, 'stay', `response=${response} 必须是 stay`);
  }
});

test('响应映射：响应结构失效一律 stay', async () => {
  const missing = await confirmDemoRiskExit(async () => ({}));
  assert.equal(missing, 'stay');

  const notNumber = await confirmDemoRiskExit(async () => ({ response: '1' }));
  assert.equal(notNumber, 'stay');

  const undefinedResponse = await confirmDemoRiskExit(async () => ({ response: undefined }));
  assert.equal(undefinedResponse, 'stay');

  const undefinedResult = await confirmDemoRiskExit(async () => undefined);
  assert.equal(undefinedResult, 'stay');

  const nullResult = await confirmDemoRiskExit(async () => null);
  assert.equal(nullResult, 'stay');

  const primitiveResult = await confirmDemoRiskExit(async () => 1);
  assert.equal(primitiveResult, 'stay');
});

test('异常：注入回调抛错或返回 rejected Promise 一律 stay', async () => {
  const thrown = await confirmDemoRiskExit(() => {
    throw new Error('弹窗失败');
  });
  assert.equal(thrown, 'stay');

  const rejected = await confirmDemoRiskExit(async () => {
    throw new Error('弹窗失败');
  });
  assert.equal(rejected, 'stay');
});

test('只有索引 1 接受：遍历 0、1、2、-1 时只有 1 得到 force', async () => {
  const outcomes = [];
  for (const response of [0, 1, 2, -1]) {
    outcomes.push(await confirmDemoRiskExit(async () => ({ response })));
  }

  assert.deepEqual(outcomes, ['stay', 'force', 'stay', 'stay']);
  assert.equal(outcomes.filter(outcome => outcome === 'force').length, 1);
});

test('导出的固定选项常量与回调实际收到的选项一致', async () => {
  const spy = createWarningSpy({ response: 0 });
  await confirmDemoRiskExit(spy.showWarning);

  assert.deepEqual(spy.calls[0], DEMO_EXIT_WARNING_OPTIONS);
});
