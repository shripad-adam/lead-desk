import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { istDayWindow, runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const normalizedSubmissionId =
      typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;

    // Insert first using the unique partial index on submission_id so concurrent
    // or retried submissions never create duplicate leads or send duplicate emails.
    const result = db
      .prepare(
        'INSERT OR IGNORE INTO leads (name, email, phone, message, team, submission_id) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(trimmedName, trimmedEmail, phone ?? null, message.trim(), leadTeam, normalizedSubmissionId);

    if (result.changes === 0 && normalizedSubmissionId) {
      const existing = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(normalizedSubmissionId);
      return res.status(200).json({ id: existing.id, duplicate: true });
    }

    await mailer.send({
      to: trimmedEmail,
      subject: 'Thanks for your enquiry',
      body: `Hi ${trimmedName}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
    });

    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayWindow(clock());
    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?')
      .get(start.toISOString(), end.toISOString());
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT
           leads.*,
           users.name AS owner_name,
           COALESCE(note_counts.notes_count, 0) AS notes_count
         FROM leads
         LEFT JOIN users ON users.id = leads.owner_id
         LEFT JOIN (
           SELECT lead_id, COUNT(*) AS notes_count
           FROM notes
           GROUP BY lead_id
         ) AS note_counts ON note_counts.lead_id = leads.id
         WHERE ${scope.where}
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT * FROM leads WHERE leads.id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT id FROM leads WHERE leads.id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
