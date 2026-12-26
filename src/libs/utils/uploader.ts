import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { randomUUID } from 'crypto';
import multer from 'multer';
import sharp from 'sharp';
import express, { Request, RequestHandler } from 'express';
import Errors, { HttpCode, Message } from '../Errors';
import { ImageWrite, uploadRoot } from './upload-lifecycle';

export const IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_PIXELS = 25_000_000;
export const PRODUCT_IMAGE_COUNT = 6;
const contexts = new WeakMap<Request, ImageWrite>();
let active = 0;
sharp.concurrency(1);
sharp.cache({ memory: 16, files: 0, items: 16 });

export function imageWrite(req: Request): ImageWrite | undefined { return contexts.get(req); }
export async function finishImages(req: Request): Promise<void> { await contexts.get(req)?.finish(); }

export function productFormInput(req: Request): Record<string, any> {
  const input: Record<string, any> = {};
  for (const key of ['productStatus', 'productCollection', 'productName', 'productPrice',
    'productLeftCount', 'productUnit', 'productVolume', 'productDesc']) {
    if (Object.prototype.hasOwnProperty.call(req.body, key)) {
      if (!['string', 'number'].includes(typeof req.body[key])) throw new Error('Invalid product field');
      input[key] = req.body[key];
    }
  }
  return input;
}

export function serveUploadedImages(): RequestHandler {
  const serve = express.static(uploadRoot(), { index: false, redirect: false, dotfiles: 'deny',
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    },
  });
  return (req, res, next) => {
    if (!/\.(png|jpe?g|webp|avif)$/i.test(req.path)) { res.sendStatus(404); return; }
    return serve(req, res, next);
  };
}

// Metadata/signatures alone do not validate pixels: always decode and re-encode.
export async function encodeImage(input: Buffer, name: string, mime: string) {
  if (input.length > IMAGE_BYTES || input.length === 0 || name.length > 160 ||
      /[\\/\x00-\x1f:]/.test(name)) throw new Error('Invalid image');
  const extension = path.extname(name).toLowerCase();
  const types: Record<string, string[]> = {
    '.png': ['image/png'], '.jpg': ['image/jpeg', 'image/jpg'],
    '.jpeg': ['image/jpeg', 'image/jpg'], '.webp': ['image/webp'], '.avif': ['image/avif'],
  };
  if (!types[extension]?.includes(mime)) throw new Error('Invalid image');
  const options = { failOn: 'warning' as const, limitInputPixels: IMAGE_PIXELS, sequentialRead: true };
  const metadata = await sharp(input, options).metadata();
  const format = metadata.format === 'heif' && metadata.compression === 'av1' ? 'avif' : metadata.format;
  const expected = extension === '.jpg' || extension === '.jpeg' ? 'jpeg' : extension.slice(1);
  if (format !== expected || !metadata.width || !metadata.height ||
      metadata.width * metadata.height > IMAGE_PIXELS || (metadata.pages ?? 1) !== 1) throw new Error('Invalid image');
  // Default output strips EXIF, XMP, ICC and other source metadata. AVIF becomes WebP.
  let pipeline = sharp(input, options).rotate().timeout({ seconds: 15 });
  const outputExtension = format === 'jpeg' ? 'jpg' : format === 'png' ? 'png' : 'webp';
  pipeline = outputExtension === 'jpg' ? pipeline.jpeg({ quality: 85 }) :
    outputExtension === 'png' ? pipeline.png({ compressionLevel: 6 }) : pipeline.webp({ quality: 85 });
  const buffer = await pipeline.toBuffer();
  if (buffer.length > IMAGE_BYTES) throw new Error('Invalid image');
  return { buffer, extension: outputExtension, mime: `image/${outputExtension === 'jpg' ? 'jpeg' : outputExtension}` };
}

function uploader(address: string) {
  if (address !== 'members' && address !== 'products') throw new Error('Invalid upload destination');
  const count = address === 'members' ? 1 : PRODUCT_IMAGE_COUNT;
  function middleware(field: string, multiple: boolean): RequestHandler {
    return function secureImageUpload(req, res, next) {
      if (!req.is('multipart/form-data')) return next();
      if (active >= 2) return res.status(503).json({ ...Errors.standard, code: 503 });
      active++;
      let temporary: string | undefined;
      let cancelled = false;
      let rejectParser: (() => void) | undefined;
      const streams = new Set<{ destroy(error?: Error): unknown }>();
      const writes = new Set<Promise<unknown>>();
      const context = new ImageWrite(uploadRoot());
      contexts.set(req, context);
      const unavailable = () => Boolean(req.aborted || (req.destroyed && !req.readableEnded) || res.destroyed);
      const cancel = () => {
        cancelled = true;
        for (const stream of streams) stream.destroy(new Error('Upload interrupted'));
        rejectParser?.();
      };
      const check = () => {
        if (cancelled || unavailable()) { cancel(); throw new Error('Upload interrupted'); }
      };
      const requestClose = () => { if (!req.readableEnded) cancel(); };
      const responseClose = () => { if (!res.writableFinished) cancel(); };
      req.on('aborted', cancel);
      req.on('error', cancel);
      req.on('close', requestClose);
      res.on('close', responseClose);
      const timer = setTimeout(() => { cancel(); req.destroy(); }, 120_000);
      timer.unref();
      const run = async () => {
        check();
        temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-image-private-'));
        // Cancellation may precede directory creation or Multer's event listeners.
        check();
        const directory = temporary;
        const storage: multer.StorageEngine = {
          _handleFile(request, file, cb) {
            if (cancelled || unavailable()) { cb(new Error('Upload interrupted')); return; }
            const filename = randomUUID();
            const target = path.join(directory, filename);
            const output = createWriteStream(target, { flags: 'wx', mode: 0o600 });
            streams.add(file.stream);
            streams.add(output);
            // Multer and this project resolve different Node stream type declarations.
            const writing = pipeline(file.stream as unknown as Parameters<typeof pipeline>[0], output).then(() => {
              cb(null, { path: target, destination: directory, filename, size: output.bytesWritten });
            }, error => {
              cb(error);
            });
            writes.add(writing);
            void writing.then(() => {
              writes.delete(writing); streams.delete(file.stream); streams.delete(output);
            }, () => {
              writes.delete(writing); streams.delete(file.stream); streams.delete(output); cancel();
            });
          },
          _removeFile(_request, file, cb) { fs.unlink(file.path).then(() => cb(null), error => cb(error)); },
        };
        const upload = multer({ storage, preservePath: true, limits: {
          fileSize: IMAGE_BYTES, files: count, fields: 20, parts: count + 20,
          fieldNameSize: 100, fieldSize: 16 * 1024, headerPairs: 100,
        } });
        check();
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const done = (error?: unknown) => {
            if (settled) return;
            settled = true;
            rejectParser = undefined;
            if (error) reject(error); else resolve();
          };
          rejectParser = () => done(new Error('Upload interrupted'));
          if (cancelled || unavailable()) { rejectParser(); return; }
          const handler = multiple ? upload.array(field, count) : upload.single(field);
          try { handler(req, res, done); } catch (error) { done(error); }
        });
        check();
        const files = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
        const encoded = [];
        for (const file of files) {
          check();
          const input = await fs.readFile(file.path);
          check();
          encoded.push(await encodeImage(input, file.originalname, file.mimetype));
          // Do not release capacity while a cancelled native job is still running.
          check();
        }
        for (let index = 0; index < files.length; index++) {
          check();
          const image = encoded[index];
          const relative = `uploads/${address}/managed/${randomUUID()}.${image.extension}`;
          await context.publish(relative, image.buffer);
          check();
          Object.assign(files[index], { path: relative, filename: path.basename(relative),
            destination: `uploads/${address}/managed`, size: image.buffer.length, mimetype: image.mime });
        }
        check();
      };
      void (async () => {
        let success = false;
        try { await run(); success = true; }
        catch { cancel(); }
        finally {
          // Single finalizer owns late mkdtemp completion, storage completion and slot release.
          try {
            await Promise.allSettled([...writes]);
            if (!success || cancelled) await context.finish();
            if (temporary) {
              const target = path.resolve(temporary);
              if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('bazzar-image-private-')) throw new Error();
              await fs.rm(target, { recursive: true, force: true });
            }
          } catch { console.warn('Private image cleanup failed'); }
          finally {
            clearTimeout(timer);
            rejectParser = undefined;
            req.removeListener('aborted', cancel);
            req.removeListener('error', cancel);
            req.removeListener('close', requestClose);
            res.removeListener('close', responseClose);
            active--;
          }
        }
        if (success && !cancelled && !unavailable()) {
          res.once('finish', () => { void context.finish(); });
          res.once('close', () => { void context.finish(); });
          next();
        } else {
          await context.finish();
          // IncomingMessage may be destroyed after a normal, fully consumed body.
          if (!res.headersSent && !unavailable()) {
            const message = req.path.includes('signup') ? Message.CREATE_FAILED : Message.UPDATE_FAILED;
            res.status(HttpCode.BAD_REQUEST).json(new Errors(HttpCode.BAD_REQUEST, message));
          }
        }
      })();
    };
  }
  return { single: (field: string) => middleware(field, false), array: (field: string) => middleware(field, true) };
}
export default uploader;
