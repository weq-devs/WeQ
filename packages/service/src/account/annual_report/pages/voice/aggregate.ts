import type { Element } from '@weq/codec';
import { decodeBody, type RawSentSpeechRow } from '@weq/db';
import { segmentWords } from '../../../text_segment';
import type { VoicePicFavorite, VoiceWord } from './types';

const CLOUD_WORD_COUNT = 26;
const FACE_RANK_LIMIT = 5;
const FALLBACK_WORD: VoiceWord = { word: '……', count: 0 };

export type VoiceAggregateSummary = {
  sentTotal: number;
  textMessages: number;
  word: VoiceWord | null;
  cloud: VoiceWord[];
  faceTop: Array<{ faceId: number; count: number; fallbackName: string }>;
  faceTotal: number;
  pic: VoicePicFavorite | null;
  picTotal: number;
};

type PicAccumulator = VoicePicFavorite;

function textContentOf(element: Extract<Element, { kind: 'text' }>): string {
  return element.textContent ?? '';
}

function isCustomPic(element: Element): element is Extract<Element, { kind: 'pic' }> {
  if (element.kind !== 'pic') return false;
  return (element.subType ?? 0) === 1 || (element.imgType ?? 0) === 2000;
}

function picKeyOf(element: Extract<Element, { kind: 'pic' }>): string {
  const md5 = String(element.md5 ?? '')
    .trim()
    .toUpperCase();
  const stem = String(element.fileName ?? '')
    .replace(/\.[^.]+$/, '')
    .trim()
    .toUpperCase();
  for (const candidate of [md5, stem]) {
    if (candidate.length >= 16 && /^[0-9A-F]+$/.test(candidate)) return candidate;
  }
  if (md5) return md5;
  if (stem) return stem;
  return String(element.fileToken ?? '').slice(0, 32) || '';
}

export function cleanFaceName(raw?: string): string {
  if (!raw) return '';
  return raw
    .replace(/^[\s[\]/（(]+/, '')
    .replace(/[\s[\]/）)]+$/, '')
    .trim();
}

function rankWords(a: VoiceWord, b: VoiceWord): number {
  return b.count - a.count || a.word.localeCompare(b.word, 'zh');
}

function pickCatchphrase(words: VoiceWord[]): VoiceWord | null {
  if (words.length === 0) return FALLBACK_WORD;
  const chinese = words.find(
    (entry) => /\p{Script=Han}/u.test(entry.word) && [...entry.word].length >= 3,
  );
  return chinese ?? words[0]!;
}

function trimCloud(words: VoiceWord[], max: number): VoiceWord[] {
  const out: VoiceWord[] = [];
  const seen = new Set<string>();
  for (const entry of words) {
    if (seen.has(entry.word)) continue;
    seen.add(entry.word);
    out.push(entry);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 纯内存「我的话」聚合器：支持直接喂已解码 `Element[]` 或未解码原始 `40800` BLOB，
 * 让主线程兜底路径与 Worker 线程共享完全一致的统计口径。
 */
export function createVoiceAggregator() {
  const wordCounts = new Map<string, number>();
  const faceCounts = new Map<number, number>();
  const faceTextById = new Map<number, string>();
  const picByKey = new Map<string, PicAccumulator>();
  let sentTotal = 0;
  let faceTotal = 0;
  let textMessages = 0;
  let picTotal = 0;

  function addDecodedRow(sendTime: bigint, elements: readonly Element[]): void {
    sentTotal += 1;
    const sendTimeSec = Number(sendTime);
    let hasText = false;
    for (const element of elements) {
      if (element.kind === 'text') {
        hasText = true;
        for (const word of segmentWords(textContentOf(element))) {
          wordCounts.set(word, (wordCounts.get(word) ?? 0) + 1);
        }
      } else if (element.kind === 'face') {
        const faceId = element.faceId;
        if (!Number.isFinite(faceId) || faceId <= 0) continue;
        faceTotal++;
        faceCounts.set(faceId, (faceCounts.get(faceId) ?? 0) + 1);
        const name = cleanFaceName(element.faceText);
        if (name && !faceTextById.has(faceId)) faceTextById.set(faceId, name);
      } else if (isCustomPic(element)) {
        picTotal++;
        const key = picKeyOf(element);
        if (!key) continue;
        let acc = picByKey.get(key);
        if (!acc) {
          acc = {
            key,
            fileName: '',
            md5: '',
            fileToken: '',
            originalUrl: '',
            sendTimeMs: 0,
            subType: element.subType ?? 0,
            imgType: element.imgType ?? 0,
            width: element.imgWidth ?? 0,
            height: element.imgHeight ?? 0,
            count: 0,
          };
          picByKey.set(key, acc);
        }
        acc.count++;
        const tMs = sendTimeSec > 0 ? sendTimeSec * 1000 : acc.sendTimeMs;
        if (tMs >= acc.sendTimeMs) {
          acc.sendTimeMs = tMs;
          if (element.fileName) acc.fileName = element.fileName;
          if (element.md5) acc.md5 = element.md5;
          if (element.fileToken) acc.fileToken = element.fileToken;
          if (element.originalUrl) acc.originalUrl = element.originalUrl;
          if (element.imgWidth) acc.width = element.imgWidth;
          if (element.imgHeight) acc.height = element.imgHeight;
          acc.subType = element.subType ?? acc.subType;
          acc.imgType = element.imgType ?? acc.imgType;
        }
      }
    }
    if (hasText) textMessages++;
  }

  function addRawBatch(rows: readonly RawSentSpeechRow[]): void {
    for (const row of rows) {
      addDecodedRow(row.sendTime, decodeBody(row.body));
    }
  }

  function finish(): VoiceAggregateSummary {
    const words = [...wordCounts.entries()]
      .map(([word, count]) => ({ word, count }))
      .sort(rankWords);
    const word = pickCatchphrase(words);
    const cloud = trimCloud([...(word ? [word] : []), ...words], CLOUD_WORD_COUNT);
    const faceTop = [...faceCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, FACE_RANK_LIMIT)
      .filter(([, count]) => count > 0)
      .map(([faceId, count]) => ({
        faceId,
        count,
        fallbackName: faceTextById.get(faceId) ?? '',
      }));
    const picWinner = [...picByKey.values()].sort(
      (a, b) => b.count - a.count || a.key.localeCompare(b.key),
    )[0];
    return {
      sentTotal,
      textMessages,
      word,
      cloud,
      faceTop,
      faceTotal,
      pic: picWinner && picWinner.count > 0 ? { ...picWinner } : null,
      picTotal,
    };
  }

  return { addDecodedRow, addRawBatch, finish };
}
