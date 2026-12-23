import { openDb, migrate } from './db.js';

const db = openDb(process.env.DB_PATH || 'data/lead-desk.db');
migrate(db);

if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) {
  console.log('Database already has data. Delete data/lead-desk.db to reseed.');
  process.exit(0);
}

const users = [
  [1, 'Asha Rao', 'asha@leaddesk.example', 'admin', 'sales'],
  [2, 'Ravi Menon', 'ravi@leaddesk.example', 'manager', 'sales'],
  [3, 'Meera Shah', 'meera@leaddesk.example', 'manager', 'accounts'],
  [4, 'Kabir Singh', 'kabir@leaddesk.example', 'member', 'sales'],
  [5, 'Neha Iyer', 'neha@leaddesk.example', 'member', 'accounts'],
];
const insertUser = db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)');
for (const u of users) insertUser.run(...u);

const firstNames = ['Aarav', 'Diya', 'Ishaan', 'Kavya', 'Rohan', 'Sara', 'Vikram', 'Zoya', 'Arjun', 'Anika'];
const lastNames = ['Kapoor', 'Nair', 'Joshi', 'Desai', 'Bose', 'Reddy', 'Malhotra', 'Pillai'];
const messages = [
  'Looking for a quote on a website redesign.',
  'Can you share your pricing for monthly social media?',
  'Need help with an invoice from last month.',
  'Interested in a video shoot for our product launch.',
  'Please call me back about the proposal.',
  'Our payment did not go through, can you check?',
];

const insertLead = db.prepare(
  'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
);
const insertNote = db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)');

const now = Date.now();
for (let i = 0; i < 400; i++) {
  const first = firstNames[i % firstNames.length];
  const last = lastNames[(i * 7) % lastNames.length];
  const team = i % 3 === 0 ? 'accounts' : 'sales';
  const owners = team === 'sales' ? [2, 4, null] : [3, 5, null];
  const created = new Date(now - i * 97 * 60 * 1000).toISOString();
  const { lastInsertRowid } = insertLead.run(
    `${first} ${last}`,
    `${first}.${last}${i}@mail.example`.toLowerCase(),
    `98${String(10000000 + i * 7919).slice(0, 8)}`,
    messages[i % messages.length],
    team,
    owners[i % owners.length],
    created,
  );
  for (let n = 0; n < i % 3; n++) {
    const noteText = `Follow-up ${n + 1}: called, waiting on a reply.`;
    insertNote.run(lastInsertRowid, team === 'sales' ? 2 : 3, noteText, noteText, created);
  }
}

console.log('Seeded 5 users and 400 leads.');
