import type { ClientSession, Connection } from 'mongoose';

// Retry an aborted transaction only; an uncertain commit must never re-run its writes.
export async function orderTransaction<T>(connection: Connection, work: (session: ClientSession) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await connection.startSession();
    let committing = false;
    try {
      session.startTransaction({ readConcern: { level: 'snapshot' }, readPreference: 'primary',
        writeConcern: { w: 'majority', wtimeout: 5000 }, maxCommitTimeMS: 5000 });
      const result = await work(session);
      committing = true;
      for (let commit = 0; ; commit++) {
        try { await session.commitTransaction(); return result; }
        catch (error: any) {
          if (commit < 2 && error.hasErrorLabel?.('UnknownTransactionCommitResult')) continue;
          throw error;
        }
      }
    } catch (error: any) {
      if (session.inTransaction()) await session.abortTransaction().catch(() => undefined);
      if (!committing && attempt < 2 && error.hasErrorLabel?.('TransientTransactionError')) {
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }
  throw new Error('Order transaction unavailable');
}
