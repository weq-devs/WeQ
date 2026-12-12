import { createHash } from 'node:crypto';
import { matchesIfNoneMatch } from './protocol_response';

/**
 * ETag 按内容版本缓存，同一版本只算一次 sha256：
 * - `etagHint`（`media_cache` 磁盘命中带来的「路径+mtimeMs+size」弱版本键）命中有界
 *   Map——磁盘缓存每次读出的都是新 Buffer，按对象身份命不中，这是头像热路径的
 *   主力缓存。文件内容一旦变化 mtimeMs/size 即变，键随之失效，故 304 语义不变；
 * - 调用方复用同一 buffer 时（imagePreview 的内容寻址缓存返回同一对象）按对象
 *   身份命中 WeakMap。
 */
const etagByHint = new Map<string, string>();
const etagByBuffer = new WeakMap<Uint8Array, string>();
const ETAG_HINT_CACHE_LIMIT = 512;

function contentEtag(data: Uint8Array, hint?: string): string {
  const hit = etagByBuffer.get(data) ?? (hint !== undefined ? etagByHint.get(hint) : undefined);
  if (hit !== undefined) return hit;
  const etag = `"${createHash('sha256').update(data).digest('base64url')}"`;
  etagByBuffer.set(data, etag);
  if (hint !== undefined) {
    if (etagByHint.size >= ETAG_HINT_CACHE_LIMIT)
      etagByHint.delete(etagByHint.keys().next().value as string);
    etagByHint.set(hint, etag);
  }
  return etag;
}

/** 头像按实际内容校验；显式换图不复用旧验证结果，过期后未变则只回 304。 */
export function avatarResponse(
  blob: { data: Uint8Array; contentType: string; etagHint?: string },
  request?: Request,
): Response {
  const etag = contentEtag(blob.data, blob.etagHint);
  const headers = {
    'Content-Type': blob.contentType,
    'Cache-Control': 'private, max-age=300',
    ETag: etag,
  };
  const refresh = request && new URL(request.url).searchParams.get('_weq_avatar_remote') === '1';
  const matches = matchesIfNoneMatch(request?.headers.get('if-none-match') ?? null, etag);
  if (!refresh && matches) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(blob.data), { headers });
}
