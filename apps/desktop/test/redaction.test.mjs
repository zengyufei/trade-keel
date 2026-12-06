import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopHost } from '../dist/host/desktop-host.js';
import {
  REDACTED,
  SYNTHETIC_SECRET_CANARY,
  createRedactingLogger,
  describeError,
  redact,
  redactFields,
} from '../dist/host/redact.js';
const SYNTH_URL_CREDENTIAL = "SYNTH_URL_CREDENTIAL_DO_NOT_LOG";

import { createCapturingLogger, createEventLog, createTrackingServices, serviceById } from './helpers.mjs';

test('redact：键值形态的凭证被替换', () => {
  assert.equal(redact(`api_key=${SYNTHETIC_SECRET_CANARY}`), `api_key=${REDACTED}`);
  assert.equal(redact('{"token": "abc123"}'), `{"token": "${REDACTED}"}`);
  assert.equal(redact('secret=abc'), `secret=${REDACTED}`);
  assert.equal(redact('普通文本不受影响'), '普通文本不受影响');
});

test('redact：非敏感键不得吞掉后面的凭证键值（回归）', () => {
  const output = redact(`Error: 连接失败：api_key=${SYNTHETIC_SECRET_CANARY}`);
  assert.ok(!output.includes(SYNTHETIC_SECRET_CANARY));
  assert.match(output, /api_key=\[REDACTED\]/);

  const nested = redact('{"detail":"note: token=abc123"}');
  assert.ok(!nested.includes('abc123'));
  assert.match(nested, /token=\[REDACTED\]/);
});

test('redact：Authorization / Bearer、URL 凭证与私钥块', () => {
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop'), `Authorization: Bearer ${REDACTED}`);
  assert.ok(!redact('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'));
  assert.equal(redact("https://user:" + SYNTH_URL_CREDENTIAL + "@example.test/path"), `https://user:${REDACTED}@example.test/path`);
  const pem = [
    "-----BEGIN " + "TEST" + " PRIVATE KEY" + "-----",
    "SYNTH_PRIVATE_KEY_BODY_DO_NOT_LOG",
    "-----END " + "TEST" + " PRIVATE KEY" + "-----",
  ].join("\n");
  assert.equal(redact(pem), '[REDACTED_PRIVATE_KEY]');
});

test('redactFields：命中凭证键名整体替换，嵌套与数组递归脱敏', () => {
  const output = redactFields({
    api_key: 'value',
    nested: { token: 'value', note: `api_key=${SYNTHETIC_SECRET_CANARY}` },
    list: [`secret=${SYNTHETIC_SECRET_CANARY}`],
    count: 3,
  });
  const nested = output.nested;
  assert.equal(output.api_key, REDACTED);
  assert.equal(nested.token, REDACTED);
  assert.equal(nested.note, `api_key=${REDACTED}`);
  assert.deepEqual(output.list, [`secret=${REDACTED}`]);
  assert.equal(output.count, 3);
});

test('describeError：只取 name 与 message，不带 stack', () => {
  const error = new Error('boom');
  const described = describeError(error);
  assert.equal(described, 'Error: boom');
  assert.ok(!described.includes('at '));
  assert.equal(describeError('plain'), 'plain');
});

test('createRedactingLogger：message 与字段都脱敏', () => {
  const lines = [];
  const logger = createRedactingLogger({
    sink: line => lines.push(line),
    scope: 'desktop_host',
  });
  logger.log('error', `启动失败：api_key=${SYNTHETIC_SECRET_CANARY}`, {
    token: SYNTHETIC_SECRET_CANARY,
    detail: `secret=${SYNTHETIC_SECRET_CANARY}`,
  });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]?.includes(SYNTHETIC_SECRET_CANARY));
  assert.ok(lines[0]?.includes(REDACTED));
});

test('宿主快照与日志都不含合成敏感标记（REQ-G-03）', async () => {
  const log = createEventLog();
  const logger = createCapturingLogger();
  const host = new DesktopHost({
    logger,
    services: createTrackingServices(
      [
        { id: 'host_context' },
        {
          id: 'state_store',
          dependsOn: ['host_context'],
          failStart: `连接失败：api_key=${SYNTHETIC_SECRET_CANARY}`,
        },
        { id: 'fixture_registry', required: false, dependsOn: ['host_context'] },
      ],
      log,
    ),
  });

  const snapshot = await host.start();
  const serialized = JSON.stringify(snapshot);
  const logs = logger.lines.join('\n');

  assert.ok(!serialized.includes(SYNTHETIC_SECRET_CANARY), '渲染进程可见的快照不得含敏感标记');
  assert.ok(!logs.includes(SYNTHETIC_SECRET_CANARY), '宿主日志不得含敏感标记');
  assert.match(serviceById(snapshot, 'state_store').reason ?? '', /api_key=\[REDACTED\]/);
  assert.equal(snapshot.host_state, 'not_ready');
});
