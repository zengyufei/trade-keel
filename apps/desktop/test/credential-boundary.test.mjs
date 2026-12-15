import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { loadCredentialVault } = await import('../dist/config/credential-vault.js');
const fixture = path.resolve('test/fixtures/credential-profile-valid.json');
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
function failure(target) {
  try { loadCredentialVault(target); assert.fail('expected failure'); } catch (error) { return error; }
}

test('allowlist and narrow connector access', () => {
  const vault = loadCredentialVault(fixture);
  const okx = vault.forConnector('okx');
  assert.match(okx.read('apiKey'), /^SYNTHETIC_ONLY_/);
  assert.throws(() => vault.forConnector('other'), error => error.code === 'credential_connector_unknown');
  assert.throws(() => okx.read('other'), error => error.code === 'credential_field_unknown');
  assert.equal(Object.prototype.toJSON in okx, false);
});

test('invalid profiles fail closed with stable sanitized errors', () => {
  const missingVersion = failure(file({ connectors: { okx: { apiKey: 'SYNTHETIC_ONLY_MISSING_VERSION' } } }));
  assert.equal(missingVersion.code, 'credential_field_missing');
  assert.equal(missingVersion.path, '$.version');
  assert.doesNotMatch(`${missingVersion.message} ${missingVersion.stack}`, /SYNTHETIC_ONLY_MISSING_VERSION|profile\.json/i);

  const cases = [
    [{ version: 1 }, 'credential_field_missing'],
    [profile({ version: 2 }), 'credential_config_version'],
    [{ ...profile(), unexpected: 'synthetic' }, 'credential_field_unknown'],
    [profile({ connectors: { other: {} } }), 'credential_connector_unknown'],
    [{ version: 1, connectors: { okx: { apiKey: 'SYNTHETIC_ONLY_X' } } }, 'credential_field_missing'],
    [profile({ connectors: { okx: { apiKey: 1, secretKey: 'x', passphrase: 'x' } } }), 'credential_format'],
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
  assert.equal((fixtureText.match(/SYNTHETIC_ONLY_/gu) ?? []).length, 3);
  const vault = loadCredentialVault(fixture);
  const connector = vault.forConnector('okx');
  assert.equal(JSON.stringify(connector), '{}');
  for (const field of ['apiKey', 'secretKey', 'passphrase']) assert.match(connector.read(field), /^SYNTHETIC_ONLY_/);
});

test('does not mutate process.env', () => {
  const before = { ...process.env };
  delete before.NODE_TEST_CONTEXT;
  loadCredentialVault(fixture).forConnector('okx').read('apiKey');
  const current = { ...process.env };
  delete current.NODE_TEST_CONTEXT;
  const expected = { ...before };
  delete expected.NODE_TEST_CONTEXT;
  assert.deepEqual(current, expected);
  for (const [key, value] of Object.entries(before)) assert.equal(current[key], value, key);
  assert.deepEqual(Object.keys(current).sort(), Object.keys(before).sort());
});
