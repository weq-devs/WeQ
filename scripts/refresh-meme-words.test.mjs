import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  candidateDates,
  dateKey,
  extractWordsFromZip,
  parseWordsJson,
  serializeWords,
  wordsZipUrl,
} from './refresh-meme-words.mjs';

/** 造一个最小 zip（只含中央目录 + 本地头），用来测解包，不碰网络。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, method } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const payload = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('词库 zip 地址与日期键按 UTC 生成', () => {
  assert.equal(
    wordsZipUrl('20261015'),
    'https://wa.qq.com/qgif-web-permanent/associate-words/20261015_lianxiangciku.zip',
  );
  assert.equal(dateKey(new Date('2026-03-04T23:59:59Z')), '20260304');
  assert.equal(dateKey(new Date('2026-03-05T00:00:00Z')), '20260305');
});

test('回看窗口含今天、新的在前、跨月正确', () => {
  assert.deepEqual(candidateDates(new Date('2026-03-05T10:00:00Z'), 4), [
    '20260305',
    '20260304',
    '20260303',
    '20260302',
  ]);
  assert.deepEqual(candidateDates(new Date('2026-01-02T00:00:00Z'), 3), [
    '20260102',
    '20260101',
    '20251231',
  ]);
});

test('正常 JSON 按原顺序解析', () => {
  const raw = '{\n  "version": "1.0.198",\n  "words": [\n    "!!!",\n    "(*´∀｀*)"\n  ]\n}';
  const parsed = parseWordsJson(raw);
  assert.equal(parsed.version, '1.0.198');
  assert.deepEqual(parsed.words, ['!!!', '(*´∀｀*)']);
});

test('官方包缺逗号时仍能取出同样的词条', () => {
  // 实测 20260203 / 20260706 等包在词条之间漏写逗号。
  const raw = [
    '{',
    '    "version": "1.0.198",',
    '    "words": [',
    '        "!!!!!!",',
    '        "!!!!",',
    '        "!!!",',
    '        "有"',
    '        "无",',
    '        "中文"',
    '    ]',
    '}',
  ].join('\n');
  const parsed = parseWordsJson(raw);
  assert.equal(parsed.version, '1.0.198');
  assert.deepEqual(parsed.words, ['!!!!!!', '!!!!', '!!!', '有', '无', '中文']);
});

test('容错路径不会把 version / words 这两个键当成词条', () => {
  const raw = '{ "version": "1.0.198", "words": [ "a", "b" ] }'.replace('",\n', '');
  const parsed = parseWordsJson(raw);
  assert.deepEqual(parsed.words, ['a', 'b']);
});

test('解析结果为空时抛错，避免写坏本地词库', () => {
  assert.throws(() => parseWordsJson('{"version":"1.0.198","words":[]}'), /为空/);
  assert.throws(() => parseWordsJson('not json'), /为空/);
});

test('序列化固定为 2 空格缩进 + 末尾换行', () => {
  const text = serializeWords('1.0.198', ['!!!', '你好']);
  assert.equal(text, '{\n  "version": "1.0.198",\n  "words": [\n    "!!!",\n    "你好"\n  ]\n}\n');
  assert.equal(serializeWords('1.0.198', ['!!!', '你好']).at(-1), '\n');
});

test('从 zip 取出 words.json，忽略 __MACOSX 与目录层级', () => {
  const payload = Buffer.from('{"version":"1.0.198","words":["啊"]}');
  for (const name of ['words.json', '20261015_lianxiangciku/words.json']) {
    const zip = makeZip([
      { name: '__MACOSX/._words.json', data: Buffer.from('resource fork'), method: 0 },
      { name, data: payload, method: 8 },
    ]);
    assert.equal(extractWordsFromZip(zip), payload.toString('utf8'), name);
  }
});

test('zip 里没有 words.json 时抛错', () => {
  const zip = makeZip([{ name: 'readme.txt', data: Buffer.from('x'), method: 0 }]);
  assert.throws(() => extractWordsFromZip(zip), /没有 words\.json/);
});
