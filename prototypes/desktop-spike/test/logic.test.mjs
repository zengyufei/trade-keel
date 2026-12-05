import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  configDir,
  markerMatches,
  parseDotEnv,
  parsePort,
  redact,
} from '../dist/host/logic.js';

test('configDir is fixed and independent from CWD', () => {
  assert.equal(
    configDir('/Users/example'),
    path.join('/Users/example', 'Library', 'Application Support', 'trade-keel-spike'),
  );
  assert.ok(configDir().endsWith(path.join('Library', 'Application Support', 'trade-keel-spike')));
});

test('parseDotEnv keeps only simple keys and strips quotes', () => {
  const env = parseDotEnv(
    [
      '# comment',
      'SPIKE_CONFIG_MARKER="marker-value"',
      "SPIKE_WS_PORT='12345'",
      'SPIKE_WS_PROXY=http://127.0.0.1:9999',
      'bad key=value',
      'EMPTY=',
    ].join('\n'),
  );
  assert.equal(env.SPIKE_CONFIG_MARKER, 'marker-value');
  assert.equal(env.SPIKE_WS_PORT, '12345');
  assert.equal(env.SPIKE_WS_PROXY, 'http://127.0.0.1:9999');
  assert.equal(env.EMPTY, '');
  assert.equal(env['bad key'], undefined);
});

test('markerMatches requires a non-empty exact match', () => {
  assert.equal(markerMatches({ SPIKE_CONFIG_MARKER: 'abc' }, 'abc'), true);
  assert.equal(markerMatches({ SPIKE_CONFIG_MARKER: 'abc' }, 'abd'), false);
  assert.equal(markerMatches({}, ''), false);
});

test('parsePort accepts 0 for kernel assignment and rejects invalid input', () => {
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('65535'), 65535);
  assert.equal(parsePort('70000'), null);
  assert.equal(parsePort('abc'), null);
  assert.equal(parsePort(undefined), null);
});

test('redact removes home and hostname', () => {
  const home = os.homedir();
  const output = redact(`${home}/Library/${os.hostname()}`, home);
  assert.ok(!output.includes(home));
  assert.ok(!output.includes(os.hostname()));
  assert.ok(output.includes('<home>'));
});
