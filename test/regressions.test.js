import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { startTestServer, addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

// --- BUG 1: Morning summary timezone window ---

test('BUG 1: digestWindow covers full IST day regardless of server local timezone', () => {
  // 2026-12-23 09:00 AM IST == 2026-12-23T03:30:00.000Z
  const now = new Date('2026-12-23T03:30:00.000Z');
  const { ymd, start, end } = digestWindow(now);

  assert.equal(ymd, '2026-12-22');
  // 2026-12-22 00:00:00.000 IST == 2026-12-21T18:30:00.000Z
  assert.equal(start.toISOString(), '2026-12-21T18:30:00.000Z');
  // 2026-12-22 23:59:59.999 IST == 2026-12-22T18:29:59.999Z
  assert.equal(end.toISOString(), '2026-12-22T18:29:59.999Z');
});

test('BUG 1: runDigest includes late-night/early-IST leads (00:00-05:29 IST) and excludes out-of-window leads', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });
  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  // Just before IST midnight of 2026-12-22 (2026-12-21 23:59:59.999 IST) -> EXCLUDE
  insert.run('Before Window', 'before@test.example', 'msg', 'sales', '2026-12-21T18:29:59.999Z');
  // Exactly IST midnight start of 2026-12-22 (00:00:00.000 IST) -> INCLUDE
  insert.run('Midnight Start', 'start@test.example', 'msg', 'sales', '2026-12-21T18:30:00.000Z');
  // 02:15 AM IST on 2026-12-22 (2026-12-21T20:45:00.000Z) -> INCLUDE
  insert.run('Late Night', 'late@test.example', 'msg', 'sales', '2026-12-21T20:45:00.000Z');
  // 23:59:59.999 IST on 2026-12-22 (2026-12-22T18:29:59.999Z) -> INCLUDE
  insert.run('End Of Day', 'end@test.example', 'msg', 'sales', '2026-12-22T18:29:59.999Z');
  // 00:00:00.000 IST on 2026-12-23 (2026-12-22T18:30:00.000Z) -> EXCLUDE
  insert.run('Next Day', 'next@test.example', 'msg', 'sales', '2026-12-22T18:30:00.000Z');

  // Scheduler runs at 09:00 AM IST on 2026-12-23
  const result = await runDigest(db, mailer, new Date('2026-12-23T03:30:00.000Z'));
  assert.equal(result.date, '2026-12-22');
  assert.deepEqual(
    result.leads.map((l) => l.name),
    ['Midnight Start', 'Late Night', 'End Of Day'],
  );
  db.close();
});

// --- BUG 2: Leads today counter persistence across restarts/instances ---

test('BUG 2: leadsToday counter persists across app restarts and separate instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-stats-'));
  const dbPath = join(dir, 'test.db');
  const fixedClock = () => new Date('2026-12-23T06:00:00.000Z'); // 11:30 AM IST

  try {
    const db1 = openDb(dbPath);
    migrate(db1);
    db1
      .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Today Lead 1', 't1@test.example', 'hi', 'sales', '2026-12-23T01:00:00.000Z');
    db1
      .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Today Early IST', 't2@test.example', 'hi', 'sales', '2026-12-22T18:45:00.000Z'); // 00:15 IST on Dec 23
    db1
      .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Yesterday Lead', 'y1@test.example', 'hi', 'sales', '2026-12-22T18:15:00.000Z'); // 23:45 IST on Dec 22
    db1.close();

    // Simulate a fresh server instance / Lambda cold start reading the same DB
    const db2 = openDb(dbPath);
    migrate(db2);
    const app = createApp({ db: db2, mailer: createMailer(db2, { delayMs: 0 }), clock: fixedClock });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/api/stats`);
      const body = await res.json();
      assert.equal(body.leadsToday, 2);
    } finally {
      await new Promise((r) => server.close(r));
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- BUG 3: Leads list N+1 query performance ---

test('BUG 3: GET /api/leads uses a constant number of SQL queries regardless of lead count', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  for (let i = 0; i < 100; i++) {
    const created = new Date(Date.now() - i * 60000).toISOString();
    const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `l${i}@test.example`, 'msg', 'sales', 2, created);
    if (i % 2 === 0) {
      insertNote.run(lastInsertRowid, 2, 'note', 'note', created);
      insertNote.run(lastInsertRowid, 2, 'note2', 'note2', created);
    }
  }

  let prepareCount = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    prepareCount += 1;
    return origPrepare(sql);
  };

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/leads`, { headers: { 'x-user-id': '1' } });
    const rows = await res.json();
    assert.equal(res.status, 200);
    assert.equal(rows.length, 100);
    // Spot-check owner_name and notes_count
    assert.equal(rows[0].owner_name, 'User 2');
    assert.equal(rows[0].notes_count, 2); // i=0 has 2 notes
    assert.equal(rows[1].notes_count, 0); // i=1 has 0 notes
    // 1 query for currentUser + 1 query for leads list = 2 queries total (not 201!)
    assert.ok(prepareCount <= 3, `Expected <= 3 SQL queries, got ${prepareCount}`);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
  }
});

// --- BUG 4: Team-based authorization ---

test('BUG 4: managers only see their own team leads in list, detail, and notes endpoints', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

    const sLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Sales Lead', email: 's@test.example', message: 'Quote', team: 'sales' },
    });
    const aLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@test.example', message: 'Invoice', team: 'accounts' },
    });

    // Admin sees both
    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.body.length, 2);

    // Sales manager sees only sales lead
    const salesList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesList.body.length, 1);
    assert.equal(salesList.body[0].id, sLead.body.id);

    // Accounts manager sees only accounts lead
    const accList = await t.request('/api/leads', { userId: 3 });
    assert.equal(accList.body.length, 1);
    assert.equal(accList.body[0].id, aLead.body.id);

    // Direct GET /api/leads/:id for another team's lead must be denied
    const crossDetail = await t.request(`/api/leads/${aLead.body.id}`, { userId: 2 });
    assert.equal(crossDetail.status, 404);

    // Direct POST /api/leads/:id/notes for another team's lead must be denied
    const crossNote = await t.request(`/api/leads/${aLead.body.id}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Sneaky note' },
    });
    assert.equal(crossNote.status, 404);

    // Own team detail and note still work
    const ownDetail = await t.request(`/api/leads/${sLead.body.id}`, { userId: 2 });
    assert.equal(ownDetail.status, 200);
    const ownNote = await t.request(`/api/leads/${sLead.body.id}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Allowed note' },
    });
    assert.equal(ownNote.status, 201);
  } finally {
    await t.close();
  }
});

// --- BUG 5: Lead notes migration preserves existing notes ---

test('BUG 5: migrating from 003 state preserves existing notes in content column', () => {
  const db = openDb(':memory:');
  try {
    // Simulate a production DB that already ran 001_init.sql and 002_notes.sql
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const file of ['001_init.sql', '002_notes.sql']) {
      db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
    }

    // Insert pre-existing user, lead, and note before 003 ran
    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const { lastInsertRowid: leadId } = db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('Existing Lead', 'e@test.example', 'msg', 'sales');
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
      leadId,
      1,
      'Original note body before migration 003',
    );

    // Now apply 003 (already applied in prod)
    db.exec(readFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
      '003_notes_content.sql',
      new Date().toISOString(),
    );

    // Run remaining migrations (004+)
    migrate(db);

    const note = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
    assert.equal(note.body, 'Original note body before migration 003');
    assert.equal(note.content, 'Original note body before migration 003');
  } finally {
    db.close();
  }
});

// --- BUG 6: Duplicate submissions and thank-you emails ---

test('BUG 6: repeated and concurrent POST /api/leads with same submission_id create only one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Double Tap',
      email: 'tap@test.example',
      message: 'Please call me',
      submission_id: 'sub-unique-123',
    };

    // Concurrent requests (simulating fast double tap)
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(r1.body.id, r2.body.id);

    // Sequential retry with same submission_id
    const r3 = await t.request('/api/leads', { method: 'POST', body: payload });
    assert.equal(r3.status, 200);
    assert.equal(r3.body.id, r1.body.id);

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});
