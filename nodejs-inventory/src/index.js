import { config } from './config.js';
import { createPool, migrate } from './db.js';
import { Inventory } from './inventory.js';
import { createServer, listen } from './server.js';

const pool = createPool({ connectionString: config.databaseUrl });
pool.on('error', () => {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'inventory', event: 'inventory.idle_database_error' }));
});

const server = createServer({
  inventory: new Inventory(pool),
  artificialDelayMs: config.artificialDelayMs,
});

try {
  await migrate(pool);
  const port = await listen(server, `${config.host}:${config.port}`);
  console.log(JSON.stringify({ time: new Date().toISOString(), service: 'inventory', event: 'inventory.started', port }));
} catch {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'inventory', event: 'inventory.start_failed' }));
  process.exitCode = 1;
  await pool.end();
}

// Finish in-flight calls before exiting (docker compose stop sends SIGTERM).
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.tryShutdown(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
