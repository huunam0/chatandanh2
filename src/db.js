import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** Persists only private codes (with hashed passwords) and voluntarily submitted reports. */
export function openDb(dataDir) {
  let file = ':memory:';
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    file = path.join(dataDir, 'chat.db');
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS codes (
      code TEXT PRIMARY KEY, hash TEXT NOT NULL, last_used INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
      reason TEXT NOT NULL, messages TEXT NOT NULL
    ) STRICT;
  `);
  const q = {
    get: db.prepare('SELECT code, hash, last_used FROM codes WHERE code = ?'),
    insert: db.prepare('INSERT OR IGNORE INTO codes (code, hash, last_used) VALUES (?, ?, ?)'),
    touch: db.prepare('UPDATE codes SET last_used = ? WHERE code = ?'),
    del: db.prepare('DELETE FROM codes WHERE code = ?'),
    stale: db.prepare('SELECT code FROM codes WHERE last_used <= ?'),
    addReport: db.prepare('INSERT INTO reports (created_at, reason, messages) VALUES (?, ?, ?)'),
    reports: db.prepare('SELECT * FROM reports ORDER BY id'),
    delReport: db.prepare('DELETE FROM reports WHERE id = ?'),
    oldReports: db.prepare('DELETE FROM reports WHERE created_at <= ?'),
  };
  return {
    getCode: (code) => q.get.get(code),
    /** @returns {boolean} false when the code already exists */
    addCode: (code, hash, now) => q.insert.run(code, hash, now).changes === 1,
    touchCode: (code, now) => void q.touch.run(now, code),
    deleteCode: (code) => q.del.run(code).changes === 1,
    staleCodes: (before) => q.stale.all(before).map((r) => r.code),
    addReport: (now, reason, messages) => void q.addReport.run(now, reason, JSON.stringify(messages)),
    listReports: () => q.reports.all().map((r) => ({ ...r, messages: JSON.parse(r.messages) })),
    deleteReport: (id) => q.delReport.run(id).changes === 1,
    purgeReports: (before) => void q.oldReports.run(before),
    close: () => db.close(),
  };
}
