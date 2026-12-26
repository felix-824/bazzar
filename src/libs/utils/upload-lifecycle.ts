import path from 'path';
import fs from 'fs/promises';
import mongoose from 'mongoose';
import MemberModel from '../../schema/Member.model';
import ProductModel from '../../schema/Product.model';
import Errors, { HttpCode, Message } from '../Errors';

export const uploadRoot = () => path.resolve(process.env.UPLOAD_ROOT || './uploads');
const managed = /^uploads\/(members|products)\/managed\/[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\.(png|jpg|webp)$/;
export async function managedTarget(root: string, relative: string, create = false): Promise<string | undefined> {
  if (!managed.test(relative)) return undefined;
  const target = path.resolve(root, relative.slice('uploads/'.length));
  const parent = path.dirname(target);
  if (create) await fs.mkdir(root, { recursive: true });
  const rootStat = await fs.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Unsafe upload root');
  for (const directory of [path.dirname(parent), parent]) {
    if (create) await fs.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Unsafe upload directory');
  }
  const realRoot = await fs.realpath(root);
  const realParent = await fs.realpath(parent);
  const suffix = path.relative(realRoot, realParent);
  if (suffix.startsWith('..') || path.isAbsolute(suffix)) throw new Error('Unsafe upload path');
  return target;
}

export async function imageReferenced(relative: string): Promise<boolean> {
  if (mongoose.connection.readyState !== 1) throw new Error('Image reference lookup unavailable');
  // Also retain slash-prefixed and absolute URL aliases, including query/fragment suffixes.
  const escaped = relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const aliases = new RegExp(`(?:^|/)${escaped}(?:[?#].*)?$`);
  const member = await MemberModel.exists({ memberImage: aliases }).read('primary').readConcern('majority').maxTimeMS(3000).exec();
  const product = await ProductModel.exists({ productImages: aliases }).read('primary').readConcern('majority').maxTimeMS(3000).exec();
  return Boolean(member || product);
}

export async function removeManagedImage(root: string, relative: string,
  referenced: (relative: string) => Promise<boolean> = imageReferenced): Promise<boolean> {
  try {
    const target = await managedTarget(root, relative);
    if (!target) return false;
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await referenced(relative)) return false;
    await fs.unlink(target);
    return true;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') console.warn('Image cleanup deferred');
    return false;
  }
}

export class ImageWrite {
  private state: 'prepared' | 'writing' | 'rejected' | 'committed' = 'prepared';
  private files: string[] = [];
  private previous: string[] = [];
  private finishing?: Promise<void>;
  constructor(private root: string) {}
  async publish(relative: string, data: Buffer) {
    const target = await managedTarget(this.root, relative, true);
    if (!target) throw new Error('Invalid upload path');
    const pending = path.join(path.dirname(target), `.${path.basename(target)}.pending`);
    const handle = await fs.open(pending, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.close();
      // link() creates a complete public file atomically and refuses to overwrite.
      await fs.link(pending, target);
      this.files.push(relative);
    } finally {
      await handle.close().catch(() => undefined);
      await fs.unlink(pending).catch(error => { if (error.code !== 'ENOENT') console.warn('Image staging cleanup deferred'); });
    }
  }
  start(previous: string[] = []) {
    if (this.state !== 'prepared' || this.finishing) throw new Error('Upload no longer available');
    this.state = 'writing'; this.previous = previous;
  }
  reject() { if (this.state === 'writing') this.state = 'rejected'; }
  commit(previous?: string[]) {
    if (this.state === 'writing') {
      if (previous) this.previous = previous;
      this.state = 'committed';
    }
  }
  finish(): Promise<void> {
    // A timeout/disconnection can mean the write actually committed. Never guess rollback.
    if (this.state === 'writing') { console.warn('Image write outcome uncertain; files retained'); return Promise.resolve(); }
    if (this.finishing) return this.finishing;
    if (this.state === 'prepared') this.state = 'rejected';
    this.finishing = (async () => {
      if (this.state === 'committed') {
        for (const old of new Set(this.previous)) if (!this.files.includes(old)) await removeManagedImage(this.root, old);
      } else {
        // No database write was submitted, or rejection was definitive.
        for (const file of this.files) await removeManagedImage(this.root, file, async () => false);
      }
    })();
    return this.finishing;
  }
}

// A stale read is only a CAS candidate: the image predicate must still match at the write.
// Every HTTP image writer publishes a fresh UUID and forbids arbitrary path reuse.
export async function conditionalImageUpdate(model: mongoose.Model<any>, id: unknown,
  update: Record<string, unknown>, field: 'memberImage' | 'productImages',
  images: ImageWrite, options: Record<string, unknown>) {
  let started = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = await model.findOne({ _id: id }, { [field]: 1 }).lean().exec();
    if (!candidate) { images.reject(); return null; }
    const previous = candidate[field];
    const filter = { _id: id, [field]: Object.prototype.hasOwnProperty.call(candidate, field) ? previous : { $exists: false } };
    if (!started) { images.start(); started = true; }
    // Majority acknowledgement precedes reference checks. Unknown write errors are never retried here.
    const result = await model.findOneAndUpdate(filter, update, {
      ...options, writeConcern: { w: 'majority', wtimeout: 10000 },
    }).select('-memberPassword -authVersion').exec();
    if (result) {
      images.commit(Array.isArray(previous) ? previous : typeof previous === 'string' ? [previous] : []);
      return result;
    }
    // A null result definitively wrote nothing; another replacement won. Refresh the CAS candidate.
  }
  images.reject();
  throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
}
