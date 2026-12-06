import fs from 'fs';
import { createGunzip } from 'zlib';

/**
 * The first `maxBytes` of a file as text, gunzipped when `gzip` is set. Only
 * that much is ever read or decompressed, in memory: nothing is written to
 * disk, so a huge or truncated backup leaves nothing behind.
 */
export async function readTextPrefix(filePath: string, maxBytes: number, gzip: boolean): Promise<string> {
  const file = fs.createReadStream(filePath);
  const source = gzip ? file.pipe(createGunzip()) : file;
  if (gzip) file.on('error', (err) => source.destroy(err)); // pipe() does not forward read errors
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of source) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= maxBytes) break;
    }
  } finally {
    source.destroy();
    file.destroy();
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}
