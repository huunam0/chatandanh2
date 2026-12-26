import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig } from './config.js';
import { startServer } from './server.js';

try {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const config = loadConfig();
  const app = await startServer(config);
  const scheme = config.tls ? 'https' : 'http';
  console.log(`Listening on ${scheme}://${config.host}:${app.port} (${app.reservedCount} reserved codes)`);
  if (!config.tls && !config.trustProxy) console.log('Development mode: plain HTTP, reachable from this computer only.');

  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      await app.close();
      process.exit(0);
    });
  }
} catch (e) {
  console.error(`Cannot start: ${e.message}`);
  process.exit(1);
}
