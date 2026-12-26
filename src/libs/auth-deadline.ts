import { AsyncLocalStorage } from 'async_hooks';
import { performance } from 'perf_hooks';

// Driver 4.3 supports these limits, but not CSOT timeoutMS or per-query AbortSignal.
export const DATABASE_TIMEOUTS = Object.freeze({
  connectTimeoutMS: 5000,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 10000,
  waitQueueTimeoutMS: 5000,
  retryReads: false,
  retryWrites: false,
});
export const AUTH_COMMAND_MS = 5000;
export const AUTH_DEADLINE_MS = 15000;

export class AuthenticationUnavailable extends Error {
  constructor() { super('Authentication unavailable'); }
}

// The timer bounds the caller, not the driver. Finite driver limits drain outstanding
// work; admission remains reserved until actual settlement, including after timeout.
export function createAuthDeadlineRunner(deadlineMS = AUTH_DEADLINE_MS, maxPending = 64, now = () => performance.now()) {
  const context = new AsyncLocalStorage<{ end: number; expired: boolean }>();
  let pending = 0;
  function check() {
    const current = context.getStore();
    if (current && (current.expired || now() >= current.end)) {
      current.expired = true;
      throw new AuthenticationUnavailable();
    }
  }
  function bound<T>(operation: () => Promise<T>): Promise<T> {
    check();
    const current = context.getStore()!;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        current.expired = true;
        reject(new AuthenticationUnavailable());
      }, Math.max(1, current.end - now()));
      // Both late fulfillment and late rejection are observed. No response/next side
      // effects belong inside this scope; callers act only after its awaited result.
      Promise.resolve().then(() => { check(); return operation(); }).then(value => {
        clearTimeout(timer);
        try { check(); resolve(value); } catch (error) { reject(error); }
      }, error => { clearTimeout(timer); reject(error); });
    });
  }
  function run<T>(operation: () => Promise<T>): Promise<T> {
    if (context.getStore()) return bound(operation);
    return context.run({ end: now() + deadlineMS, expired: false }, () => bound(operation));
  }
  function database<T>(operation: () => Promise<T>): Promise<T> {
    return run(async () => {
      check();
      if (pending >= maxPending) throw new AuthenticationUnavailable();
      pending++;
      // Do not release capacity merely because bound() rejected on its deadline.
      return Promise.resolve().then(() => { check(); return operation(); })
        .finally(() => { pending--; });
    });
  }
  return { run, database, check, pending: () => pending };
}

export const authDeadline = createAuthDeadlineRunner();
