import 'dotenv/config';

import config from './config.js';
import { buildServer } from './server.js';
import { createDb } from './db.js';

const db = createDb(config.dbPath);
const app = buildServer({ db, config });

async function start() {
  try {
    await app.listen({ port: config.port, host: config.host });
    app.log.info(`task-list listening on http://${config.host}:${config.port}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

async function shutdown(signal) {
  app.log.info(`received ${signal}, shutting down`);
  try {
    await app.close();
    db.close();
    process.exit(0);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();