/**
 * 凭证分槽边界（契约 §2 L1）。
 *
 * - profile 结构升级到 version 2：`connectors.okx.demo` / `connectors.okx.live` 两个槽位；
 * - 沙盘不引用任何凭证（`sandbox` 不是合法槽位，直接拒绝）；
 * - 两个槽位**不得互相回退**：请求的槽位缺失即拒绝；
 * - legacy version 1 扁平结构不绑定任何模式 → 在 demo / live 下一律拒绝使用（fail closed）。
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { loadCredentialVault } = await import('../dist/config/credential-vault.js');
const fixture = path.resolve('test/fixtures/credential-profile-valid.json');
const legacyFixture = path.resolve('test/fixtures/credential-profile-v1-legacy.json');
const originalEnv = { ...process.env };

function profile(overrides = {}) {
  const base = JSON.parse(readFileSync(fixture, 'utf8'));
  return { ...base, ...overrides, connectors: { ...base.connectors, ...(overrides.connectors ?? {}) } };
}
function file(value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tk64-'));
  const target = path.join(dir, 'profile.json');
  writeFileSync(target, JSON.stringify(value));
  return target;
}
function failure(target, slot = 'demo') {
  try { loadCredentialVault(target, slot); assert.fail('expected failure'); } catch (error) { return error; }
}

test('allowlist and narrow connector access', () => {
  const vault = loadCredentialVault(fixture, 'demo');
  const okx = vault.forConnector('okx');
  assert.match(okx.read('apiKey'), /^SYNTHETIC_ONLY_/);
  assert.throws(() => vault.forConnector('other'), error => error.code === 'credential_connector_unknown');
  assert.throws(() => okx.read('other'), error => error.code === 'credential_field_unknown');
  assert.equal(Object.prototype.toJSON in okx, false);
});

test('两个槽位互不回退：demo 槽读不到 live 槽的值', () => {
  const demo = loadCredentialVault(fixture, 'demo').forConnector('okx');
  const live = loadCredentialVault(fixture, 'live').forConnector('okx');
  assert.notEqual(demo.read('apiKey'), live.read('apiKey'));
  assert.notEqual(demo.read('secretKey'), live.read('secretKey'));
  assert.notEqual(demo.read('passphrase'), live.read('passphrase'));
  // 槽位缺失即拒绝，不回退到另一个槽位。
  const onlyDemo = profile({
    connectors: { okx: { demo: JSON.parse(readFileSync(fixture, 'utf8')).connectors.okx.demo } },
  });
  const missing = failure(file(onlyDemo), 'live');
  assert.equal(missing.code, 'credential_field_missing');
  assert.equal(missing.path, '$.connectors.okx.live');
});

test('沙盘不引用任何凭证：sandbox 槽位一律拒绝', () => {
  const error = failure(fixture, 'sandbox');
  assert.equal(error.code, 'credential_connector_unknown');
  assert.equal(error.path, '$.connectors');
});

test('legacy version 1 扁平结构在 demo / live 下一律拒绝（fail closed，需显式迁移）', () => {
  for (const slot of ['demo', 'live']) {
    const error = failure(legacyFixture, slot);
    assert.equal(error.code, 'credential_config_version', slot);
    assert.equal(error.path, '$.version');
  }
  // 版本号是唯一的分槽结构标识：version 3 也不接受。
  const future = failure(file(profile({ version: 3 })), 'demo');
  assert.equal(future.code, 'credential_config_version');
});

test('invalid profiles fail closed with stable sanitized errors', () => {
  const missingVersion = failure(file({ connectors: { okx: { demo: { apiKey: 'SYNTHETIC_ONLY_MISSING_VERSION' } } } }));
  assert.equal(missingVersion.code, 'credential_field_missing');
  assert.equal(missingVersion.path, '$.version');
  assert.doesNotMatch(`${missingVersion.message} ${missingVersion.stack}`, /SYNTHETIC_ONLY_MISSING_VERSION|profile\.json/i);

  const cases = [
    [{ version: 1 }, 'credential_config_version'],
    [{ version: 2 }, 'credential_field_missing'],
    [{ ...profile(), unexpected: 'synthetic' }, 'credential_field_unknown'],
    [profile({ connectors: { other: {} } }), 'credential_connector_unknown'],
    [{ version: 2, connectors: { okx: { demo: { apiKey: 'SYNTHETIC_ONLY_X' } } } }, 'credential_field_missing'],
    [profile({ connectors: { okx: { demo: { apiKey: 1, secretKey: 'x', passphrase: 'x' } } } }), 'credential_format'],
    [profile({ connectors: { okx: { demo: { apiKey: 'SYNTHETIC_ONLY_X', secretKey: 'x', passphrase: 'x' }, other: {} } } }), 'credential_field_unknown'],
  ];
  for (const [value, code] of cases) {
    const error = failure(file(value));
    if (error.code === 'ERR_ASSERTION') assert.fail(error);
    assert.equal(error.code, code);
    assert.match(error.path, /^\$[.A-Za-z]*$/);
    assert.equal(error.stack, `Error: ${error.message}`);
    assert.doesNotMatch(`${error.message} ${error.stack}`, /synthetic|profile\.json|TK_SYNTHETIC|SYNTHETIC_ONLY/i);
  }
  const malformed = file('{"version":');
  assert.equal(failure(malformed).code, 'credential_format');
  const missing = path.join(tmpdir(), 'tk64-missing-profile.json');
  const unavailable = failure(missing);
  assert.equal(unavailable.code, 'credential_unavailable');
  assert.equal(unavailable.path, '$');
  assert.doesNotMatch(`${unavailable.message} ${unavailable.stack}`, /tk64|profile\.json|ENOENT/i);
  const unreadable = file(profile());
  chmodSync(unreadable, 0o000);
  try { assert.equal(failure(unreadable).code, 'credential_permission'); } finally { chmodSync(unreadable, 0o600); }
});

test('fixture contains only synthetic markers and successful reads do not expose serialization', () => {
  const fixtureText = readFileSync(fixture, 'utf8');
  assert.equal((fixtureText.match(/SYNTHETIC_ONLY_/gu) ?? []).length, 6);
  const connector = loadCredentialVault(fixture, 'demo').forConnector('okx');
  assert.equal(JSON.stringify(connector), '{}');
  for (const field of ['apiKey', 'secretKey', 'passphrase']) assert.match(connector.read(field), /^SYNTHETIC_ONLY_/);
});

test('does not mutate process.env', () => {
  const before = { ...process.env };
  delete before.NODE_TEST_CONTEXT;
  loadCredentialVault(fixture, 'demo').forConnector('okx').read('apiKey');
  const current = { ...process.env };
  delete current.NODE_TEST_CONTEXT;
  const expected = { ...before };
  delete expected.NODE_TEST_CONTEXT;
  assert.deepEqual(current, expected);
  for (const [key, value] of Object.entries(before)) assert.equal(current[key], value, key);
  assert.deepEqual(Object.keys(current).sort(), Object.keys(before).sort());
});
