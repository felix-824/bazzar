import { Application, CookieOptions, RequestHandler, Response } from 'express';
import session, { SessionOptions, Store } from 'express-session';
import cors from 'cors';
import { AUTH_TIMER } from './config';
import Errors, { HttpCode, Message } from './Errors';

export const SESSION_COOKIE_NAME = 'connect.sid';
export const SESSION_DURATION = 6 * 3600 * 1000;

export interface SecurityConfig {
  production: boolean;
  publicOrigin: string;
  allowedOrigins: string[];
  trustProxy: false | 'loopback';
}

function configuredOrigin(value: string, production: boolean): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || (production && url.protocol !== 'https:')) {
    throw new Error('Invalid security origin configuration');
  }
  return url.origin;
}

export function getSecurityConfig(env: NodeJS.ProcessEnv = process.env): SecurityConfig {
  const production = env.NODE_ENV === 'production';
  if (production && !env.PUBLIC_ORIGIN) throw new Error('PUBLIC_ORIGIN is required in production');
  if (env.TRUST_PROXY && env.TRUST_PROXY !== 'loopback') {
    throw new Error('TRUST_PROXY must be unset or loopback');
  }
  const publicOrigin = configuredOrigin(env.PUBLIC_ORIGIN || 'http://localhost:3001', production);
  const frontendOrigin = configuredOrigin(env.FRONTEND_ORIGIN || (production ? publicOrigin : 'http://localhost:5173'), production);
  return { production, publicOrigin, allowedOrigins: [...new Set([publicOrigin, frontendOrigin])], trustProxy: env.TRUST_PROXY === 'loopback' ? 'loopback' : false };
}

export function cookieAttributes(config = getSecurityConfig()): CookieOptions {
  return { httpOnly: true, secure: config.production, sameSite: 'lax', path: '/' };
}

export function authCookieOptions(config = getSecurityConfig()): CookieOptions {
  return { ...cookieAttributes(config), maxAge: AUTH_TIMER * 3600 * 1000 };
}

export function clearAuthCookie(res: Response): void {
  res.cookie('accessToken', '', { ...cookieAttributes(), maxAge: 0 });
}

export function clearSessionCookie(res: Response): void {
  res.cookie(SESSION_COOKIE_NAME, '', { ...cookieAttributes(), maxAge: 0 });
}

export function validateSessionSecret(secret: string | undefined, config = getSecurityConfig()): string {
  if (!secret || (config.production && secret.length < 32)) throw new Error('A valid session secret is required');
  return secret;
}

export function sessionOptions(store: Store, secret: string | undefined, config = getSecurityConfig()): SessionOptions {
  return {
    name: SESSION_COOKIE_NAME, secret: validateSessionSecret(secret, config), store,
    // connect-mongodb-session has no touch(); resave retains its expiry behavior.
    resave: typeof store.touch !== 'function', saveUninitialized: false,
    cookie: { ...cookieAttributes(config), maxAge: SESSION_DURATION },
  };
}

export function secureSession(store: Store, secret: string | undefined, config = getSecurityConfig()): RequestHandler {
  const middleware = session(sessionOptions(store, secret, config));
  return (req, res, next) => middleware(req, res, (error?: unknown) => {
    if (error) {
      if (res.headersSent) { res.destroy(); return; }
      return res.status(Errors.standard.code).json(Errors.standard);
    }
    return next();
  });
}

export function csrfProtection(config: SecurityConfig): RequestHandler {
  return (req, res, next) => {
    res.vary('Origin');
    res.vary('Referer');
    res.vary('Sec-Fetch-Site');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    try {
      const origin = req.get('Origin');
      const source = origin !== undefined ? origin : req.get('Referer');
      if (!source || source === 'null' || req.get('Sec-Fetch-Site') === 'cross-site') throw new Error();
      const parsed = new URL(source);
      if (parsed.username || parsed.password || !config.allowedOrigins.includes(parsed.origin)) throw new Error();
      if (origin !== undefined && (parsed.pathname !== '/' || parsed.search || parsed.hash)) throw new Error();
      return next();
    } catch {
      return res.status(HttpCode.FORBIDDEN).json(new Errors(HttpCode.FORBIDDEN, Message.NOT_AUTHENTICATED));
    }
  };
}

export function installRequestSecurity(app: Application, config = getSecurityConfig()): void {
  app.set('trust proxy', config.trustProxy);
  app.use(cors({
    origin: (origin, callback) => callback(null, Boolean(origin && config.allowedOrigins.includes(origin))),
    credentials: true,
  }));
  app.use((req, res, next) => {
    if (config.production && !req.secure) {
      return res.status(HttpCode.FORBIDDEN).json(new Errors(HttpCode.FORBIDDEN, Message.NOT_AUTHENTICATED));
    }
    return next();
  });
  // Validate source before body parsers, session persistence, or Multer disk writes.
  app.use(csrfProtection(config));
}
