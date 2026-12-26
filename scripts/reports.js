// Lists reports sent by users: npm run reports      Deletes one: npm run reports -- delete <id>
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const db = openDb(loadConfig().dataDir);
// Reports are written by strangers: strip control characters so they cannot drive the terminal.
const safe = (s) => s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '\uFFFD');
const time = (ms) => new Date(ms).toLocaleString('sv');

const [action, id] = process.argv.slice(2);
if (action === 'delete') {
  console.log(db.deleteReport(Number(id)) ? `Report ${id} deleted.` : `No report ${id}.`);
} else {
  const reports = db.listReports();
  if (!reports.length) console.log('No reports.');
  for (const r of reports) {
    console.log(`\n#${r.id}  ${time(r.created_at)}\nReason: ${safe(r.reason) || '(none)'}`);
    for (const m of r.messages) console.log(`  [${time(m.at)}] ${safe(m.from)}: ${safe(m.text).replaceAll('\n', '\n      ')}`);
  }
}
db.close();
