import type { Application } from 'express';
export function installHealth(app: Application, ready: () => Promise<boolean>) {
  app.get('/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
  app.get('/ready', async (_req, res) => {
    try {
      if (await ready()) return res.set('Cache-Control', 'no-store').json({ status: 'ready' });
    } catch { /* Report no internal database, index or session details. */ }
    return res.status(503).set('Cache-Control', 'no-store').json({ status: 'unavailable' });
  });
}
