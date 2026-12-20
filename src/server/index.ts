import 'dotenv/config';
import { resolve } from 'node:path';
import { createDb } from './db.js';
import { createApp } from './routes/api.js';

const host = process.env.HOST?.trim() || '127.0.0.1';
const port = Number(process.env.PORT || 3001);
const dbPath = resolve(process.cwd(), process.env.DB_PATH?.trim() || './data/xgraph.sqlite');

const db = createDb(dbPath);
const app = createApp({ db });

const server = app.listen(port, host, () => {
  console.log(`X-Graph API listening on http://${host}:${port} (db: ${dbPath})`);
});

function shutdown() {
  if (typeof app.locals.cancelHarvests === 'function') {
    app.locals.cancelHarvests();
  }
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
