// Adds or updates a reserved code: npm run reserve -- <code>      Removes one: npm run reserve -- <code> --remove
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT, loadConfig } from '../src/config.js';
import { hashPassword } from '../src/passwords.js';
import { loadReserved } from '../src/reserved.js';
import { MAX_PASSWORD, MIN_RESERVED_PASSWORD, isCode } from '../src/validate.js';

async function readPasswords() {
  const tty = process.stdin.isTTY;
  const rl = readline.createInterface({ input: process.stdin, output: tty ? process.stdout : undefined, terminal: tty });
  if (!tty) {
    for await (const line of rl) return [line, line];
    return ['', ''];
  }
  const ask = (label) =>
    new Promise((resolve) => {
      process.stdout.write(label);
      rl._writeToOutput = () => {}; // do not echo the password
      rl.question('', (answer) => {
        process.stdout.write('\n');
        resolve(answer);
      });
    });
  const both = [await ask('Password: '), await ask('Repeat password: ')];
  rl.close();
  return both;
}

try {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const file = loadConfig().reservedFile;
  const [code, flag] = process.argv.slice(2);
  if (!isCode(code)) throw new Error('Usage: npm run reserve -- <code> [--remove]   (4-20 characters: a-z, 0-9, _)');
  const codes = loadReserved(file);
  if (flag === '--remove') {
    if (!codes.delete(code)) throw new Error(`"${code}" is not reserved`);
  } else {
    const [password, again] = await readPasswords();
    if (password !== again) throw new Error('The passwords do not match');
    if ([...password].length < MIN_RESERVED_PASSWORD || password.length > MAX_PASSWORD) {
      throw new Error(`Reserved codes need a password of ${MIN_RESERVED_PASSWORD} to ${MAX_PASSWORD} characters`);
    }
    codes.set(code, await hashPassword(password));
  }
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ codes: [...codes].map(([code, hash]) => ({ code, hash })) }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  console.log(`Saved ${file}. Restart the server to apply.`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
