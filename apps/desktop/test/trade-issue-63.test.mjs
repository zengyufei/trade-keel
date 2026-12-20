import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TradeSession } from '../dist/main/trade-session.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';

const dirs = [];
test.after(() => dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));
function openSession(mode = 'demo') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue63-'));
  dirs.push(dir);
  const file = path.join(dir, 'trade.sqlite3');
  const driver = new SqliteDriver({ filePath: file });
  driver.open(); migrateUp(driver); driver.close();
  return new TradeSession({ mode, accountId: `acct_${mode}_issue63`, databaseFilePath: file, now: () => '2026-12-20T00:00:00Z' });
}

test('同作用域 force-exit audit append/read is idempotent and scoped', () => {
  const session = openSession();
  session.appendForceExitAudit('explicit_quit:1');
  session.appendForceExitAudit('explicit_quit:1');
  session.close();
  const reader = new SqliteDriver({ filePath: path.join(dirs[0], 'trade.sqlite3') });
  reader.open();
  const rows = reader.all('SELECT * FROM audit_events WHERE mode = ? AND account_id = ?', ['demo', 'acct_demo_issue63']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_id, 'host.toggle:explicit_quit:1');
  assert.equal(rows[0].action, 'host.toggle');
  assert.equal(rows[0].actor, 'user');
  assert.deepEqual(JSON.parse(rows[0].payload), { accepted_unmanaged_fill_risk: true });
  reader.close();
});

test('non-demo session exit audit remains unavailable', () => {
  const session = openSession('live');
  assert.throws(() => session.appendForceExitAudit('explicit_quit:live'));
  session.close();
});
