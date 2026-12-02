/**
 * Minimal ZIP reader for importing several blueprints at once.
 *
 * The official blueprint site exports a folder of share-code JSON files; users hand it over zipped,
 * so the importer needs to look inside without pulling in a library. Only what such archives use is
 * supported: stored and deflated entries, no ZIP64, no encryption. Inflating goes through
 * `DecompressionStream('deflate-raw')`, which every browser this app supports already has.
 */

export interface ZipEntry {
  name: string;
  /** Entry payload; deflated entries are inflated here so callers never need the details. */
  text: () => Promise<string>;
}

interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

function findEndOfCentralDirectory(view: DataView): number {
  // The EOCD is the last thing in the file, followed by a comment of up to 64 KiB.
  const start = Math.max(0, view.byteLength - 0xffff - 22);
  for (let offset = view.byteLength - 22; offset >= start; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) return offset;
  }
  throw Error('不是有效的 zip 文件');
}

function readCentralDirectory(view: DataView, bytes: Uint8Array): CentralEntry[] {
  const eocd = findEndOfCentralDirectory(view);
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries: CentralEntry[] = [];
  const decoder = new TextDecoder('utf-8');
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) throw Error('zip 目录损坏');
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    entries.push({ name, method, compressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** The data offset of a local header, whose extra field may differ from the central directory's. */
function dataOffset(view: DataView, localOffset: number): number {
  if (view.getUint32(localOffset, true) !== 0x04034b50) throw Error('zip 条目损坏');
  return localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
}

async function inflate(bytes: Uint8Array, method: number): Promise<Uint8Array> {
  if (method === 0) return bytes;
  if (method !== 8) throw Error(`不支持的 zip 压缩方式：${method}`);
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reads every `.json` entry of a zip archive. Directories and other file types are ignored. */
export async function readZipEntries(blob: Blob): Promise<ZipEntry[]> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8');
  return readCentralDirectory(view, bytes)
    .filter(entry => !entry.name.endsWith('/') && /\.json$/i.test(entry.name))
    .map(entry => ({
      name: entry.name.split('/').pop() ?? entry.name,
      text: async () => {
        const start = dataOffset(view, entry.localOffset);
        const raw = bytes.subarray(start, start + entry.compressedSize);
        return decoder.decode(await inflate(raw, entry.method));
      },
    }));
}
