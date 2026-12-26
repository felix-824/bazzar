import { createHash } from 'crypto';
import mongoose from 'mongoose';
import RevokedToken, { REVOCATION_INDEXES } from '../schema/RevokedToken.model';
import { JwtIdentity } from '../libs/types/auth';
import { authDeadline, AUTH_COMMAND_MS } from '../libs/auth-deadline';

const initialized = new WeakMap<object, object>();
export const revocationStoreReady = () => RevokedToken.db.readyState === 1 && Boolean(RevokedToken.db.db) && initialized.get(RevokedToken) === RevokedToken.db.db;
export const hashJti = (jti: string) => createHash('sha256').update(jti).digest('hex');

export function verifyRevocationIndexes(indexes: any[]): void {
  for (const expected of REVOCATION_INDEXES) {
    const actual = indexes.find(index => index.name === expected.options.name);
    if (!actual || JSON.stringify(actual.key) !== JSON.stringify(expected.key) ||
        actual.sparse || actual.partialFilterExpression || actual.collation ||
        ('unique' in expected.options && actual.unique !== true) ||
        (!('unique' in expected.options) && actual.unique === true) ||
        (!('expireAfterSeconds' in expected.options) && actual.expireAfterSeconds !== undefined) ||
        ('expireAfterSeconds' in expected.options && actual.expireAfterSeconds !== 0)) {
      throw new Error('Required token revocation indexes unavailable');
    }
  }
}

export async function initializeRevocationStore(model: mongoose.Model<any> = RevokedToken, createIndexes = true): Promise<void> {
  return authDeadline.run(async () => {
  const db = model.db.db;
  if (model.db.readyState !== 1 || !db) throw new Error('Token revocation store unavailable');
  initialized.delete(model);
  // Create only the required indexes; never sync/drop unrelated indexes or repair conflicting definitions.
  if (createIndexes) for (const index of REVOCATION_INDEXES) await authDeadline.database(() => model.collection.createIndex(index.key, { ...index.options, maxTimeMS: AUTH_COMMAND_MS }));
  verifyRevocationIndexes(await authDeadline.database(() => model.collection.listIndexes({ maxTimeMS: AUTH_COMMAND_MS }).toArray()));
  initialized.set(model, db);
  });
}

class TokenRevocationService {
  constructor(private readonly model: mongoose.Model<any> = RevokedToken) {}
  private ready() {
    if (this.model.db.readyState !== 1 || !this.model.db.db || initialized.get(this.model) !== this.model.db.db) {
      throw new Error('Token revocation store unavailable');
    }
  }
  async isRevoked(identity: JwtIdentity): Promise<boolean> {
    this.ready();
    return Boolean(await authDeadline.database(() => this.model.exists({ jtiHash: hashJti(identity.jti) })
      .read('primary').readConcern('linearizable').maxTimeMS(AUTH_COMMAND_MS).exec()));
  }
  async revoke(identity: JwtIdentity): Promise<void> {
    return authDeadline.run(async () => {
    this.ready();
    const record = { jtiHash: hashJti(identity.jti), memberId: identity._id, expiresAt: new Date(identity.exp * 1000) };
    try {
      const result = await authDeadline.database(() => this.model.updateOne({ jtiHash: record.jtiHash }, { $setOnInsert: record },
        { upsert: true, maxTimeMS: AUTH_COMMAND_MS, writeConcern: { w: 'majority', wtimeout: AUTH_COMMAND_MS } }).exec());
      if (!result.acknowledged) throw new Error('Revocation acknowledgement unavailable');
    } catch (error: any) {
      // Concurrent unique-key insertion is safe only after a durable matching record is confirmed.
      if (error?.code !== 11000) throw error;
    }
    const saved = await authDeadline.database(() => this.model.findOne({ jtiHash: record.jtiHash }).read('primary')
      .readConcern('linearizable').maxTimeMS(AUTH_COMMAND_MS).lean().exec());
    if (!saved || String(saved.memberId) !== identity._id || saved.expiresAt.getTime() !== record.expiresAt.getTime()) {
      throw new Error('Revocation persistence unavailable');
    }
    });
  }
}
export default TokenRevocationService;
