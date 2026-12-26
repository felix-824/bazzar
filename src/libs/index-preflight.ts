import mongoose from 'mongoose';
import { REVOCATION_INDEXES } from '../schema/RevokedToken.model';
import { CHECKOUT_INDEX } from '../schema/Order.model';

// Read-only: no init(), syncIndexes(), createIndex(), repairs or record updates.
export async function checkIndexCompatibility() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) throw new Error('Database unavailable');
  const db = mongoose.connection.db;
  const expected = [
    { collection: 'members', key: { memberNick: 1 }, options: { name: 'memberNick_1', unique: true } },
    ...REVOCATION_INDEXES.map(index => ({ collection: 'jwt_revocations', ...index })),
    { collection: 'orders', ...CHECKOUT_INDEX },
    { collection: 'orderItems', key: { orderId: 1 }, options: { name: 'order_items_order' } },
  ];
  for (const item of expected) {
    const options: any = item.options;
    const exists = await db.listCollections({ name: item.collection }, { nameOnly: true }).hasNext();
    if (!exists) continue;
    const collection = db.collection(item.collection);
    const indexes = await collection.listIndexes({ maxTimeMS: 5000 }).toArray();
    for (const actual of indexes.filter(value => value.name === options.name || JSON.stringify(value.key) === JSON.stringify(item.key))) {
      if (actual.name !== options.name || JSON.stringify(actual.key) !== JSON.stringify(item.key) ||
          Boolean(actual.unique) !== Boolean(options.unique) || actual.sparse || actual.collation ||
          JSON.stringify(actual.partialFilterExpression) !== JSON.stringify(options.partialFilterExpression) ||
          actual.expireAfterSeconds !== options.expireAfterSeconds) throw new Error('Required index definition conflict');
    }
    if (options.unique) {
      const group = Object.fromEntries(Object.keys(item.key).map(key => [key, '$' + key]));
      const duplicates = await collection.aggregate([
        ...(options.partialFilterExpression ? [{ $match: options.partialFilterExpression }] : []),
        { $group: { _id: group, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 1 },
      ], { maxTimeMS: 5000 }).hasNext();
      if (duplicates) throw new Error('Required unique index has incompatible records');
    }
  }
  return { compatible: true };
}
