import { JunctionService } from './app/junction-service.js';
import { buildApp } from './http/app.js';

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = process.env.DB_PATH ?? './data/interlock.db';

const svc = new JunctionService({ dbPath: DB_PATH });
await svc.start();

// First boot only: seed Junction A so the console has something to show.
if (svc.list().length === 0) {
  svc.create({ id: 'junction-a', name: 'Junction A' });
  console.log('Seeded junction-a');
}

const server = buildApp(svc).listen(PORT, () => {
  console.log(`Interlock API listening on http://localhost:${PORT} (db: ${DB_PATH})`);
});

const shutdown = (signal: string) => {
  console.log(`${signal}: shutting down`);
  server.close();
  svc.stop();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
