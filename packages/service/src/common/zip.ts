import { OperationError } from './operation_error';
/**
 * 最小二进制格式读取器（zip 中央目录 + sfnt 字体头校验）。
 *
 * 为什么 zip 要读**中央目录**而不是本地文件头：QQ 表情 / 装扮 CDN 的包时有流式
 * 压出来的（置了 data descriptor 标志，flag bit 3），本地头里的压缩/解压尺寸全是 0，
 * 真实尺寸写在数据之后。照本地头扫法会解出 0 字节或错位的垃圾数据 —— 字体包踩过
 * 这个坑：ttf 文件能落盘、体积看着正常，但内容错位，送进 Chromium 后 OTS 校验直接
 * 拒绝（`head: Failed to parse table`）。
 *
 * 这里从尾部的 EOCD 定位中央目录，按中央目录里的权威尺寸取数据 —— 这也是 zip
 * 规范要求的正确读法。只支持 store(0) 与 deflate(8)，够用且没有加密分支。
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { closeSync, openSync, readSync } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

/** zip 里的一个文件条目（已解压）。 */
export interface ZipEntry {
  /** 条目路径，形如 `358/apng/358.png`（分隔符统一为 `/`）。 */
  name: string;
  data: Buffer;
}

/** {@link buildZip} 的入参条目。 */
export interface ZipWriteEntry {
  /** 条目路径，分隔符统一为 `/`。 */
  name: string;
  data: Buffer;
}

/** 用户导入包必须显式限制解压分配；不传时保留原有 CDN 包的宽容读取。 */
export interface ZipReadLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_MIN_SIZE = 22;
/** EOCD 后面可跟最多 64KB 注释，只需回扫这么远。 */
const EOCD_SEARCH_LIMIT = 0xffff + EOCD_MIN_SIZE;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
/** 文件名按 UTF-8 编码（中文文件名必须置这一位）。 */
const FLAG_UTF8 = 0x0800;

let crcTable: Uint32Array | null = null;

/** RFC 1952 CRC-32。首次调用时建表，后续复用。 */
function crc32(data: Buffer, previous = 0): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = previous ^ 0xffffffff;
  for (const byte of data) {
    crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value, 0);
  return out;
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0, 0);
  return out;
}

/** zip 条目的路径规范化 + 越界校验（防 `../` 解压逃逸）。 */
function zipEntryName(name: string): string {
  if (/^[/\\]/.test(name)) throw new Error(`非法的 zip 条目路径: ${name}`);
  const normalized = name.replace(/\\/g, '/');
  const segments = normalized.split('/');
  // `C:/...` 这类盘符路径在 Windows 上也是绝对路径，不能只拦前导斜杠。
  if (/^[A-Za-z]:\//.test(normalized)) throw new Error(`非法的 zip 条目路径: ${name}`);
  if (!normalized || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`非法的 zip 条目路径: ${name}`);
  }
  return normalized;
}

/**
 * 生成一个 zip（中央目录版）。默认对每项试 deflate，压不小就原样 store；
 * 文件名一律按 UTF-8 写入，中文文件名在 Windows 资源管理器里也能正常显示。
 */
export function buildZip(
  entries: readonly ZipWriteEntry[],
  opts: { compress?: boolean } = {},
): Buffer {
  if (entries.length > 0xffff) throw new Error('zip 条目数超过 65535');
  const compress = opts.compress ?? true;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(zipEntryName(entry.name), 'utf-8');
    const raw = entry.data;
    const deflated = compress ? deflateRawSync(raw) : raw;
    const useDeflate = compress && deflated.length < raw.length;
    const stored = useDeflate ? deflated : raw;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const crc = crc32(raw);

    const local = Buffer.concat([
      u32(SIG_LOCAL),
      u16(20), // version needed
      u16(FLAG_UTF8),
      u16(method),
      u16(0), // mod time
      u16(0), // mod date
      u32(crc),
      u32(stored.length),
      u32(raw.length),
      u16(name.length),
      u16(0), // extra
      name,
      stored,
    ]);
    locals.push(local);

    centrals.push(
      Buffer.concat([
        u32(SIG_CENTRAL),
        u16(20), // version made by
        u16(20), // version needed
        u16(FLAG_UTF8),
        u16(method),
        u16(0), // mod time
        u16(0), // mod date
        u32(crc),
        u32(stored.length),
        u32(raw.length),
        u16(name.length),
        u16(0), // extra
        u16(0), // comment
        u16(0), // disk start
        u16(0), // internal attrs
        u32(0), // external attrs
        u32(offset),
        name,
      ]),
    );

    offset += local.length;
  }

  const central = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(SIG_EOCD),
    u16(0), // disk
    u16(0), // central dir disk
    u16(entries.length),
    u16(entries.length),
    u32(central.length),
    u32(offset),
    u16(0), // comment length
  ]);
  return Buffer.concat([...locals, central, eocd]);
}

/** 复用 ZIP 中央目录与 CRC 规则，逐块写入已生成的文件，不把整包图片堆进内存。 */
export async function writeZipFile(
  path: string,
  entries: readonly { name: string; path: string }[],
  options: { signal?: AbortSignal; progress?: (done: number, total: number) => void } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  if (entries.length > 0xffff) throw new Error('zip 条目数超过 65535');
  const names = entries.map((entry) => Buffer.from(zipEntryName(entry.name), 'utf8'));
  if (new Set(names.map((name) => name.toString('utf8'))).size !== names.length)
    throw new Error('ZIP 条目路径重复');
  if (names.some((name) => name.length > 0xffff)) throw new Error('ZIP 条目路径过长');
  const temporary = `${path}.${randomUUID()}.part`;
  const output = await open(temporary, 'wx', 0o600);
  let offset = 0;
  const central: Buffer[] = [];
  const append = async (bytes: Buffer) => {
    options.signal?.throwIfAborted();
    if (offset + bytes.length > 0xffffffff) throw new Error('ZIP 超过 4 GiB，请分批导出');
    await output.writeFile(bytes);
    offset += bytes.length;
  };
  try {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const name = names[index]!;
      const start = offset;
      const flags = FLAG_UTF8 | 0x0008;
      const input = await open(entry.path, 'r');
      let size = 0;
      let crc = 0;
      try {
        const info = await input.stat();
        if (!info.isFile()) throw new Error('ZIP 来源不是普通文件');
        if (info.size > 0xffffffff) throw new Error('ZIP 单文件超过 4 GiB');
        await append(
          Buffer.concat([
            u32(SIG_LOCAL),
            u16(20),
            u16(flags),
            u16(METHOD_STORE),
            u16(0),
            u16(0),
            u32(0),
            u32(0),
            u32(0),
            u16(name.length),
            u16(0),
            name,
          ]),
        );
        for await (const chunk of input.createReadStream({
          autoClose: false,
          highWaterMark: 64 * 1024,
          ...(options.signal ? { signal: options.signal } : {}),
        })) {
          const bytes = Buffer.from(chunk);
          crc = crc32(bytes, crc);
          size += bytes.length;
          await append(bytes);
        }
        if (size !== info.size) throw new Error('ZIP 来源在读取期间发生变化');
      } finally {
        await input.close();
      }
      await append(Buffer.concat([u32(0x08074b50), u32(crc), u32(size), u32(size)]));
      central.push(
        Buffer.concat([
          u32(SIG_CENTRAL),
          u16(20),
          u16(20),
          u16(flags),
          u16(METHOD_STORE),
          u16(0),
          u16(0),
          u32(crc),
          u32(size),
          u32(size),
          u16(name.length),
          u16(0),
          u16(0),
          u16(0),
          u16(0),
          u32(0),
          u32(start),
          name,
        ]),
      );
      options.progress?.(index + 1, entries.length);
    }
    const start = offset;
    for (const bytes of central) await append(bytes);
    const centralSize = offset - start;
    await append(
      Buffer.concat([
        u32(SIG_EOCD),
        u16(0),
        u16(0),
        u16(entries.length),
        u16(entries.length),
        u32(centralSize),
        u32(start),
        u16(0),
      ]),
    );
    await output.close();
    options.signal?.throwIfAborted();
    await link(temporary, path);
  } finally {
    await output.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

/**
 * 解出 zip 里的全部文件条目。目录条目会被跳过；遇到不支持的压缩方法或越界偏移
 * 时跳过该条目而不是整包失败。zip 本身不可解析（无 EOCD）时返回空数组。
 */
export function readZipEntries(zip: Buffer, limits?: ZipReadLimits): ZipEntry[] {
  return decodeZipEntries(zip, limits);
}

function decodeZipEntries(
  zip: Buffer,
  limits?: ZipReadLimits,
  selection?: { match: (name: string) => boolean; maxEntryBytes?: number; first?: boolean },
): ZipEntry[] {
  if (
    limits &&
    [limits.maxEntries, limits.maxEntryBytes, limits.maxTotalBytes].some(
      (value) => !Number.isSafeInteger(value) || value < 1,
    )
  )
    throw new Error('ZIP 读取限制无效');
  const eocd = findEocd(zip);
  if (eocd < 0) {
    if (limits) throw new OperationError('ZIP 目录缺失或已截断', 'expected');
    return [];
  }

  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const centralStart = offset;
  const centralEnd = centralStart + zip.readUInt32LE(eocd + 12);
  if (limits) {
    if (count > limits.maxEntries) throw new Error('ZIP 条目数超限');
    if (
      zip.readUInt16LE(eocd + 4) !== 0 ||
      zip.readUInt16LE(eocd + 6) !== 0 ||
      zip.readUInt16LE(eocd + 8) !== count ||
      eocd + EOCD_MIN_SIZE + zip.readUInt16LE(eocd + 20) !== zip.length ||
      centralEnd !== eocd
    )
      throw new Error('ZIP 目录结构不受支持或已损坏');
  }
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let total = 0;

  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== SIG_CENTRAL) {
      if (limits) throw new Error('ZIP 中央目录已损坏');
      break;
    }

    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const uncompressedSize = zip.readUInt32LE(offset + 24);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    if (limits) {
      if (offset + 46 + nameLen + extraLen + commentLen > centralEnd)
        throw new Error('ZIP 中央目录已截断');
      if (flags & 0x41) throw new Error('不支持加密 ZIP');
      if (
        zip.readUInt16LE(offset + 34) !== 0 ||
        (method === METHOD_STORE && compressedSize !== uncompressedSize)
      )
        throw new Error('ZIP 条目结构不受支持或已损坏');
      if (((zip.readUInt32LE(offset + 38) >>> 16) & 0xf000) === 0xa000)
        throw new Error('不支持 ZIP 链接条目');
      if (
        uncompressedSize > limits.maxEntryBytes ||
        total + uncompressedSize > limits.maxTotalBytes
      )
        throw new Error('ZIP 解压体积超限');
    }
    const name = zip.toString('utf-8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (limits) {
      const checked = zipEntryName(name.endsWith('/') ? name.slice(0, -1) : name);
      if (names.has(checked)) throw new Error('ZIP 条目路径重复');
      names.add(checked);
    }
    if (name.endsWith('/')) continue;
    const normalizedName = name.replace(/\\/g, '/');
    if (selection && !selection.match(normalizedName)) continue;
    if (
      selection?.maxEntryBytes !== undefined &&
      (uncompressedSize > selection.maxEntryBytes ||
        (method === METHOD_STORE && compressedSize > selection.maxEntryBytes))
    )
      continue;
    if (localOffset + 30 > zip.length) {
      if (limits) throw new Error('ZIP 本地头已截断');
      continue;
    }

    // 本地头的 name/extra 长度可能与中央目录不同（extra 常见差异），必须重读。
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (
      limits &&
      (zip.readUInt32LE(localOffset) !== SIG_LOCAL ||
        zip.readUInt16LE(localOffset + 8) !== method ||
        zip.readUInt16LE(localOffset + 6) !== flags ||
        dataEnd > centralStart ||
        zip.toString('utf-8', localOffset + 30, localOffset + 30 + localNameLen) !== name)
    )
      throw new Error('ZIP 本地头与中央目录不一致');
    if (dataEnd > zip.length) continue;

    const raw = zip.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === METHOD_STORE) {
      data = Buffer.from(raw);
    } else if (method === METHOD_DEFLATE) {
      try {
        data = inflateRawSync(
          raw,
          limits
            ? {
                maxOutputLength: Math.max(
                  1,
                  Math.min(limits.maxEntryBytes, limits.maxTotalBytes - total),
                ),
              }
            : selection?.maxEntryBytes === undefined
              ? undefined
              : { maxOutputLength: selection.maxEntryBytes },
        );
      } catch {
        if (limits) throw new Error('ZIP 条目无法在体积限制内解压');
        continue;
      }
    } else {
      if (limits) throw new Error('ZIP 压缩方法不受支持');
      continue;
    }
    if (data.length !== uncompressedSize) {
      if (limits) throw new Error('ZIP 条目体积不匹配');
      continue;
    }
    if (limits && crc32(data) !== crc) throw new Error('ZIP 条目校验失败');
    total += data.length;

    entries.push({ name: normalizedName, data });
    if (selection?.first) break;
  }

  if (limits && offset !== centralEnd) throw new Error('ZIP 中央目录条目数不匹配');

  return entries;
}

/** 从尾部回扫 EOCD 记录的偏移；找不到返回 -1。 */
function findEocd(zip: Buffer): number {
  const start = Math.max(0, zip.length - EOCD_SEARCH_LIMIT);
  for (let i = zip.length - EOCD_MIN_SIZE; i >= start; i -= 1) {
    if (zip.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/**
 * 从 zip 里解出第一个满足 `match` 的文件。
 *
 * 只解压匹配的条目。返回 null 表示包里没有可用的匹配条目。
 */
export function extractFromZip(
  zip: Buffer,
  match: (name: string) => boolean,
  maxEntryBytes?: number,
): Buffer | null {
  return decodeZipEntries(zip, undefined, { match, maxEntryBytes, first: true })[0]?.data ?? null;
}

/**
 * 同 {@link extractFromZip}，但收集**全部**满足 `match` 的条目而不是命中第一个就
 * 返回 —— 气泡整泡帧动画是几十个独立 PNG，没法复用「只找一个」的那个函数。
 */
export function extractAllFromZip(zip: Buffer, match: (name: string) => boolean): ZipEntry[] {
  return decodeZipEntries(zip, undefined, { match });
}

/**
 * PNG 的 IHDR 宽高。非 PNG / 过短时返回 null。
 *
 * 只吃头部 24 字节，所以调用方可以只读文件前 24 字节 —— 装扮的帧图动辄几十 KB，
 * 为拿一个尺寸整张读进来不划算。
 */
export function pngSize(data: Buffer): { w: number; h: number } | null {
  // 8 字节签名 + 4 长度 + 4 类型 'IHDR' + 4 宽 + 4 高
  if (data.length < 24) return null;
  if (data.readUInt32BE(0) !== 0x89504e47) return null;
  if (data.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: data.readUInt32BE(16), h: data.readUInt32BE(20) };
}

/** 从字体包里解出 ttf。 */
export function extractFirstTtf(zip: Buffer): Buffer | null {
  return extractFromZip(zip, (n) => /\.ttf$/i.test(n));
}

/**
 * 校验一份 ttf 是否是能直接喂给浏览器的标准 sfnt。
 *
 * 装扮字体库里混杂着少数「内容保护」款（实测 itemId 20125、20563 都是）：zip 解压
 * 完全正确、sfnt 头和 table 目录的 checksum/searchRange 都对得上，但 `glyf` 表只是
 * 4 字节的桩，真正的轮廓数据被塞进两张私有表 `FTFG`/`FTFH`，并把标准里恒为 0 的
 * `head.glyphDataFormat` 改写成了 ASCII "FT"（0x4654）当自己的格式标记。这不是
 * OTS（Chromium 的字体安全校验）认识的 TrueType，送进 `@font-face` 会在解析 head 表
 * 那步直接被拒（`OTS parsing error: head: Failed to parse table`）——控制台看到的
 * 「Failed to decode downloaded font」就是这么来的，不是下载/网络问题。
 *
 * QQ 官方客户端显然认得这种私有格式（有自己的解码器），这边没有对应的解压算法，
 * 只能识别出来当「装不了」处理，别让这类文件流到渲染层。
 */
export function isRenderableSfnt(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  const version = buf.readUInt32BE(0);
  // 0x00010000 = TrueType outlines,'OTTO' = CFF outlines,'true'/'typ1' 是老 mac 变体。
  if (![0x00010000, 0x4f54544f, 0x74727565, 0x74797031].includes(version)) return false;
  const numTables = buf.readUInt16BE(4);
  if (numTables === 0 || numTables > 128) return false;
  const dirEnd = 12 + numTables * 16;
  if (buf.length < dirEnd) return false;
  for (let i = 0; i < numTables; i += 1) {
    const off = 12 + i * 16;
    if (buf.toString('latin1', off, off + 4) !== 'head') continue;
    const tableOffset = buf.readUInt32BE(off + 8);
    const tableLength = buf.readUInt32BE(off + 12);
    if (tableLength < 54 || tableOffset + 54 > buf.length) return false;
    return buf.readUInt16BE(tableOffset + 52) === 0; // glyphDataFormat,标准恒为 0
  }
  return false; // 没有 head 表,肯定不是能渲染的字体
}

const SFNT_VERSIONS = new Set([0x00010000, 0x4f54544f, 0x74727565, 0x74797031]);

function sfntLineHeightRatio(
  unitsPerEm: number,
  ascent: number,
  descent: number,
  lineGap: number,
): number | null {
  if (unitsPerEm <= 0) return null;
  const total = ascent - descent + lineGap;
  if (total <= 0) return null;
  return Math.round((total / unitsPerEm) * 10000) / 10000;
}

/** 从内存中的 SFNT 字体读取 `hhea` 行高与 `unitsPerEm` 的比值。 */
export function readSfntLineHeightEm(buf: Buffer): number | null {
  if (buf.length < 12) return null;
  if (!SFNT_VERSIONS.has(buf.readUInt32BE(0))) return null;
  const numTables = buf.readUInt16BE(4);
  if (numTables === 0 || numTables > 128) return null;
  const dirEnd = 12 + numTables * 16;
  if (buf.length < dirEnd) return null;

  let headOff = -1;
  let headLen = 0;
  let hheaOff = -1;
  let hheaLen = 0;
  for (let i = 0; i < numTables; i += 1) {
    const off = 12 + i * 16;
    const tag = buf.toString('latin1', off, off + 4);
    if (tag === 'head') {
      headOff = buf.readUInt32BE(off + 8);
      headLen = buf.readUInt32BE(off + 12);
    } else if (tag === 'hhea') {
      hheaOff = buf.readUInt32BE(off + 8);
      hheaLen = buf.readUInt32BE(off + 12);
    }
  }
  if (headOff < 0 || hheaOff < 0 || headLen < 20 || hheaLen < 10) return null;
  if (headOff + 20 > buf.length || hheaOff + 10 > buf.length) return null;
  return sfntLineHeightRatio(
    buf.readUInt16BE(headOff + 18),
    buf.readInt16BE(hheaOff + 4),
    buf.readInt16BE(hheaOff + 6),
    buf.readInt16BE(hheaOff + 8),
  );
}

/** 仅按偏移读取磁盘 SFNT 的 `head` / `hhea` 度量，不把整份大字体读进内存。 */
export function readSfntFileLineHeightEm(filePath: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(12);
    if (readSync(fd, header, 0, 12, 0) !== 12) return null;
    if (!SFNT_VERSIONS.has(header.readUInt32BE(0))) return null;
    const numTables = header.readUInt16BE(4);
    if (numTables === 0 || numTables > 128) return null;
    const dirBytes = numTables * 16;
    const dir = Buffer.alloc(dirBytes);
    if (readSync(fd, dir, 0, dirBytes, 12) !== dirBytes) return null;

    let headOff = -1;
    let headLen = 0;
    let hheaOff = -1;
    let hheaLen = 0;
    for (let i = 0; i < numTables; i += 1) {
      const off = i * 16;
      const tag = dir.toString('latin1', off, off + 4);
      if (tag === 'head') {
        headOff = dir.readUInt32BE(off + 8);
        headLen = dir.readUInt32BE(off + 12);
      } else if (tag === 'hhea') {
        hheaOff = dir.readUInt32BE(off + 8);
        hheaLen = dir.readUInt32BE(off + 12);
      }
    }
    if (headOff < 0 || hheaOff < 0 || headLen < 20 || hheaLen < 10) return null;

    const head = Buffer.alloc(20);
    const hhea = Buffer.alloc(10);
    if (readSync(fd, head, 0, 20, headOff) !== 20) return null;
    if (readSync(fd, hhea, 0, 10, hheaOff) !== 10) return null;
    return sfntLineHeightRatio(
      head.readUInt16BE(18),
      hhea.readInt16BE(4),
      hhea.readInt16BE(6),
      hhea.readInt16BE(8),
    );
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
