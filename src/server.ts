import dotenv from 'dotenv';
// Production receives its environment from PM2/Node --env-file; never fall back to a checkout .env.
if (process.env.NODE_ENV !== 'production') dotenv.config();
import mongoose from 'mongoose';
import { runtimeConfig } from './libs/production';
import { DATABASE_TIMEOUTS } from './libs/auth-deadline';
import type { Server } from 'http';

let server: Server | undefined;
let application: typeof import('./app') | undefined;
let stopping = false;

async function start() {
  const config = runtimeConfig();
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  await mongoose.connect(config.uri, { ...DATABASE_TIMEOUTS, bufferCommands: false });
  // Load models after disabling automatic collection/index changes.
  const { checkIndexCompatibility } = require('./libs/index-preflight') as typeof import('./libs/index-preflight');
  await checkIndexCompatibility();
  const { initializeRevocationStore } = require('./models/TokenRevocation.service') as typeof import('./models/TokenRevocation.service');
  const { initializeOrderStore } = require('./models/Order.service') as typeof import('./models/Order.service');
  const Member = require('./schema/Member.model').default as typeof import('./schema/Member.model').default;
  await Member.collection.createIndex({ memberNick: 1 }, { unique: true, name: 'memberNick_1', maxTimeMS: 5000 });
  await initializeRevocationStore();
  await initializeOrderStore();
  application = require('./app') as typeof import('./app');
  await application.sessionStoreReady;
  application.default.locals.startupReady = true;
  server = application.default.listen(config.port, config.host, () => {
    console.log('Bazzar ready');
    if (process.send) process.send('ready');
  });
  server.on('error', () => { console.error('Backend listener unavailable'); void stop(1); });
}

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (application) application.default.locals.startupReady = false;
  const deadline = setTimeout(() => process.exit(1), 20000);
  deadline.unref();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  try {
    await Promise.all([mongoose.disconnect(), application?.sessionStore.client?.close()]);
    clearTimeout(deadline);
    process.exit(code);
  } catch { process.exit(1); }
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
start().catch(() => { console.error('Backend configuration/database initialization unavailable'); void stop(1); });

