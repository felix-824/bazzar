import mongoose, { Schema } from 'mongoose';

export const REVOCATION_INDEXES = [
  { key: { jtiHash: 1 }, options: { name: 'revoked_jti_unique', unique: true } },
  { key: { expiresAt: 1 }, options: { name: 'revoked_expiry_ttl', expireAfterSeconds: 0 } },
] as const;

const schema = new Schema({
  jtiHash: { type: String, required: true, match: /^[a-f\d]{64}$/ },
  memberId: { type: Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true },
}, { collection: 'jwt_revocations', strict: 'throw', autoIndex: false, autoCreate: false, bufferCommands: false });
for (const index of REVOCATION_INDEXES) schema.index(index.key, index.options);

export default mongoose.model('RevokedToken', schema);
