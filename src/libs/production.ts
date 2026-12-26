import mongoose from 'mongoose';
import path from 'path';
import fs from 'fs';
import { DATABASE_TIMEOUTS } from './auth-deadline';
import { getSecurityConfig } from './security';

export function runtimeConfig(env: NodeJS.ProcessEnv = process.env, appRoot = path.resolve(__dirname, '../..')) {
  const production = env.NODE_ENV === 'production';
  const port = Number(env.PORT || 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  if (!env.MONGO_URL) throw new Error('Database configuration required');
  if (env.SESSION_COLLECTION && !/^[a-zA-Z][\w-]{0,100}$/.test(env.SESSION_COLLECTION)) throw new Error('Invalid session collection');
  getSecurityConfig(env);
  if (production) {
    if (env.TRUST_PROXY !== 'loopback') throw new Error('Production requires loopback proxy trust');
    if (!env.SECRET_TOKEN || env.SECRET_TOKEN.length < 32 || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
      throw new Error('Production authentication secrets required');
    }
    if (!env.MONGO_URL.startsWith('mongodb://')) throw new Error('Production requires a standard non-SRV database URI');
    try {
      const client = new mongoose.mongo.MongoClient(env.MONGO_URL, { ...DATABASE_TIMEOUTS });
      const options = client.options;
      if (!options.tls || options.tlsInsecure || options.rejectUnauthorized === false || options.checkServerIdentity !== undefined ||
          !options.replicaSet || options.directConnection || options.readPreference.mode !== 'primary' ||
          !options.credentials?.username || !options.credentials?.password ||
          !/\/[^/?]+$/.test(env.MONGO_URL.split('?')[0].slice(env.MONGO_URL.lastIndexOf('@') + 1))) throw new Error();
    } catch { throw new Error('Invalid production database TLS/replica-set configuration'); }
    if (!env.UPLOAD_ROOT || !path.isAbsolute(env.UPLOAD_ROOT)) throw new Error('Absolute persistent UPLOAD_ROOT required');
    const stat = fs.lstatSync(env.UPLOAD_ROOT);
    const relative = path.relative(fs.realpathSync(appRoot), fs.realpathSync(env.UPLOAD_ROOT));
    if (!stat.isDirectory() || stat.isSymbolicLink() || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
      throw new Error('Uploads must live outside the replaceable application directory');
    }
    fs.accessSync(env.UPLOAD_ROOT, fs.constants.R_OK | fs.constants.W_OK);
  }
  return { production, port, host: production ? '127.0.0.1' : '0.0.0.0', uri: env.MONGO_URL };
}
