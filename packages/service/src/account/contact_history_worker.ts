/** 自包含函数供 worker 执行；不捕获主线程闭包，桌面和 Web 共用同一实现。 */
export function contactHistoryWorker(
  encode: (value: unknown) => unknown,
  load: NodeRequire,
  projectFields: typeof import('./contact_field_history').projectContactHistoryFields,
  decode: typeof import('./contact_history').decodeContactValue,
) {
  const { parentPort, workerData } = load(
    'node:worker_threads',
  ) as typeof import('node:worker_threads');
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  const { createHash } = load('node:crypto') as typeof import('node:crypto');
  const { brotliCompressSync, brotliDecompressSync, constants, deflateRawSync, inflateRawSync } =
    load('node:zlib') as typeof import('node:zlib');
  const { mkdirSync, statSync } = load('node:fs') as typeof import('node:fs');
  const { dirname } = load('node:path') as typeof import('node:path');
  mkdirSync(dirname(workerData.path), { recursive: true });
  const db = new DatabaseSync(workerData.path);
  const defaultBusyTimeout = 'PRAGMA busy_timeout=1000';
  db.exec(defaultBusyTimeout);
  db.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
    PRAGMA journal_size_limit=8388608; PRAGMA wal_autocheckpoint=256;
    CREATE TABLE IF NOT EXISTS content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL,
      source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash),
      first_at REAL NOT NULL, last_at REAL NOT NULL, effective_hash TEXT REFERENCES content(hash));
    CREATE INDEX IF NOT EXISTS history_entity ON versions(entity,first_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS history_stream ON versions(entity,category,source,scope,first_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS history_entity_id ON versions(entity,id);
    CREATE TABLE IF NOT EXISTS field_progress(entity TEXT NOT NULL,member_uid TEXT NOT NULL,cursor INTEGER NOT NULL,PRIMARY KEY(entity,member_uid));
    CREATE TABLE IF NOT EXISTS field_changed(entity TEXT NOT NULL,member_uid TEXT NOT NULL,field TEXT NOT NULL,PRIMARY KEY(entity,member_uid,field));
    CREATE TABLE IF NOT EXISTS field_versions(entity TEXT NOT NULL,member_uid TEXT NOT NULL,field TEXT NOT NULL,stream TEXT NOT NULL,
      version_id INTEGER NOT NULL,first_at REAL NOT NULL,last_at REAL NOT NULL,value TEXT NOT NULL,
      PRIMARY KEY(entity,member_uid,field,version_id));
    CREATE INDEX IF NOT EXISTS field_stream ON field_versions(entity,member_uid,field,stream,version_id DESC);
    CREATE INDEX IF NOT EXISTS field_progress_member ON field_progress(member_uid) WHERE member_uid!='';
    CREATE INDEX IF NOT EXISTS field_versions_member ON field_versions(member_uid) WHERE member_uid!='';
    CREATE INDEX IF NOT EXISTS field_changed_member ON field_changed(member_uid) WHERE member_uid!='';`);
  db.exec(
    'CREATE TABLE IF NOT EXISTS avatar_content(version_id INTEGER PRIMARY KEY,hash TEXT NOT NULL)',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS avatar_pending(version_id INTEGER PRIMARY KEY,url TEXT NOT NULL); CREATE INDEX IF NOT EXISTS avatar_pending_url ON avatar_pending(url)',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS field_index_meta(key TEXT PRIMARY KEY,version INTEGER NOT NULL)',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_member_history_latest(
      entity TEXT NOT NULL, uid TEXT NOT NULL, uin TEXT NOT NULL, version_id INTEGER NOT NULL,
      at REAL NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(entity,uid));
    CREATE INDEX IF NOT EXISTS group_member_history_uin
      ON group_member_history_latest(entity,uin,at DESC,version_id DESC);
    CREATE TABLE IF NOT EXISTS group_member_history_progress(
      entity TEXT PRIMARY KEY, version_id INTEGER NOT NULL, row_offset INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS group_roster_snapshot(
      entity TEXT PRIMARY KEY, hash TEXT NOT NULL, data BLOB NOT NULL) WITHOUT ROWID;
  `);
  if (
    Number(
      db.prepare("SELECT version FROM field_index_meta WHERE key='format'").get()?.version ?? 0,
    ) !== 5
  ) {
    db.exec(
      "BEGIN IMMEDIATE; DELETE FROM field_progress; DELETE FROM field_versions; DELETE FROM field_changed; INSERT OR REPLACE INTO field_index_meta VALUES('format',5); COMMIT;",
    );
  }
  if (
    !db
      .prepare('PRAGMA table_info(versions)')
      .all()
      .some((column) => column.name === 'effective_hash')
  )
    db.exec('ALTER TABLE versions ADD COLUMN effective_hash TEXT REFERENCES content(hash)');
  const putContent = db.prepare('INSERT OR IGNORE INTO content VALUES(?,?,?)');
  const getContent = db.prepare('SELECT codec,data FROM content WHERE hash=?');
  const latestVersion = db.prepare(
    "SELECT * FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (?='' OR completeness=?) ORDER BY first_at DESC,id DESC LIMIT 1",
  );
  const getRosterSnapshot = db.prepare(
    'SELECT hash,data FROM group_roster_snapshot WHERE entity=?',
  );
  const putRosterSnapshot = db.prepare(
    'INSERT OR REPLACE INTO group_roster_snapshot VALUES(?,?,?)',
  );
  const getRosterContents = db.prepare(
    'SELECT codec,data FROM json_each(?) LEFT JOIN content ON content.hash=json_each.value ORDER BY json_each.key',
  );
  const rosterSources = ['local', 'online', 'legacy'];
  const recentRoots = new Map<string, string>();
  const knownLinks = new Map<string, string>();
  const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
  function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`)
      .join(',')}}`;
  }
  function blob(value: unknown) {
    const text = canonical(value),
      hash = hashOf(text);
    if (!getContent.get(hash)) {
      const raw = Buffer.from(text);
      const zipped =
        raw.length > 256
          ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
          : raw;
      putContent.run(
        hash,
        zipped.length < raw.length ? 1 : 0,
        zipped.length < raw.length ? zipped : raw,
      );
    }
    return hash;
  }
  // 数组条目各存一份；名单每次仅增加变化成员及压缩后的引用清单。
  function pack(value: unknown): unknown {
    if (Array.isArray(value)) return { a: value.map((item) => blob(pack(item))) };
    if (value && typeof value === 'object')
      return {
        o: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pack(item)])),
      };
    return { v: value };
  }
  function unpack(value: unknown): unknown {
    const node = value as { a?: string[]; o?: Record<string, unknown>; v?: unknown };
    if (node.a) return node.a.map((hash) => unpack(readBlob(hash)));
    if (node.o)
      return Object.fromEntries(Object.entries(node.o).map(([key, item]) => [key, unpack(item)]));
    return node.v;
  }
  function parseBlob(row: Record<string, unknown> | undefined): unknown {
    if (!row?.data) throw new Error('历史内容缺失');
    const bytes = Buffer.from(row.data as Uint8Array);
    return JSON.parse((row.codec === 1 ? brotliDecompressSync(bytes) : bytes).toString('utf8'));
  }
  function readBlob(hash: string): unknown {
    return parseBlob(getContent.get(hash));
  }
  function groupRosterCandidates(key: string) {
    // 同一来源按首次观察时间选版本，跨来源比较最近观察时间。
    return rosterSources
      .map((source) => latestVersion.get(key, 'members', source, '', 'complete', 'complete'))
      .filter((row) => row !== undefined)
      .sort((a, b) => Number(b.last_at) - Number(a.last_at));
  }
  function versionContentHash(row: Record<string, unknown>) {
    return String(row.effective_hash ?? row.hash);
  }
  function saveRosterSnapshot(key: string, hash: string, list: unknown[]) {
    putRosterSnapshot.run(key, hash, deflateRawSync(JSON.stringify(list), { level: 1 }));
  }
  function saveObservedRoster(key: string, hash: string, list: unknown[]) {
    if (getRosterSnapshot.get(key)?.hash === hash) return;
    const newest = groupRosterCandidates(key)[0];
    if (newest && versionContentHash(newest) === hash) saveRosterSnapshot(key, hash, list);
  }
  function latestGroupRoster(key: string) {
    const cached = getRosterSnapshot.get(key);
    for (const row of groupRosterCandidates(key)) {
      const hash = versionContentHash(row);
      if (cached?.hash === hash) {
        try {
          const value = JSON.parse(inflateRawSync(cached.data as Uint8Array).toString('utf8'));
          if (Array.isArray(value)) return decode(value);
        } catch {
          // 快照可从历史版本重建。
        }
      }
      let value: unknown, result: unknown;
      try {
        const root = readBlob(hash) as { a?: string[] };
        value = Array.isArray(root?.a)
          ? getRosterContents.all(JSON.stringify(root.a)).map((item) => unpack(parseBlob(item)))
          : unpack(root);
        result = decode(value);
      } catch {
        // 历史内容读不到时继续使用其余来源。
        continue;
      }
      if (Array.isArray(value)) {
        db.exec('PRAGMA busy_timeout=0');
        try {
          saveRosterSnapshot(key, hash, value);
        } catch {
          // 同库正在写入时先返回名册，下次读取可以再补快照。
        } finally {
          db.exec(defaultBusyTimeout);
        }
      }
      return result;
    }
    return null;
  }
  function merge(previous: unknown, next: unknown): unknown {
    if (
      !previous ||
      !next ||
      typeof previous !== 'object' ||
      typeof next !== 'object' ||
      Array.isArray(previous) ||
      Array.isArray(next)
    )
      return next;
    const old = previous as Record<string, unknown>,
      value = next as Record<string, unknown>;
    if (Object.hasOwn(value, '$type') || Object.hasOwn(old, '$type')) return next;
    const result = { ...old };
    for (const [key, field] of Object.entries(value)) {
      if (field && typeof field === 'object' && Reflect.get(field, '$type') === 'undefined')
        continue;
      Object.defineProperty(result, key, {
        value: merge(old[key], field),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }
  function entity(key: string) {
    return String(db.prepare('SELECT entity FROM aliases WHERE alias=?').get(key)?.entity ?? key);
  }
  function rememberLink(uid: string, uin: string) {
    knownLinks.set(uid, uin);
    if (knownLinks.size > 20000) knownLinks.delete(knownLinks.keys().next().value!);
  }
  function link(uid: string, uin: string) {
    if (!/^u_[\w-]+$/.test(uid) || !/^\d+$/.test(uin) || /^0+$/.test(uin)) return;
    if (knownLinks.get(uid) === uin) return;
    const a = entity(`friend:${uid}`),
      b = entity(`friend:${uin}`);
    if (
      a === b &&
      db.prepare('SELECT entity FROM aliases WHERE alias=?').get(`friend:${uid}`)?.entity === a &&
      db.prepare('SELECT entity FROM aliases WHERE alias=?').get(`friend:${uin}`)?.entity === a
    ) {
      rememberLink(uid, uin);
      return;
    }
    if (a !== b) {
      db.prepare('DELETE FROM field_progress WHERE entity IN (?,?)').run(a, b);
      db.prepare('DELETE FROM field_versions WHERE entity IN (?,?)').run(a, b);
      db.prepare('DELETE FROM field_changed WHERE entity IN (?,?)').run(a, b);
      db.prepare("DELETE FROM field_progress WHERE member_uid=? AND member_uid!=''").run(uid);
      db.prepare("DELETE FROM field_versions WHERE member_uid=? AND member_uid!=''").run(uid);
      db.prepare("DELETE FROM field_changed WHERE member_uid=? AND member_uid!=''").run(uid);
      db.prepare('UPDATE versions SET entity=? WHERE entity=?').run(a, b);
      db.prepare('UPDATE aliases SET entity=? WHERE entity=?').run(a, b);
    }
    db.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)').run(`friend:${uin}`, a);
    db.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)').run(`friend:${uid}`, a);
    rememberLink(uid, uin);
  }
  function observe(input: Record<string, unknown>) {
    const key = entity(String(input.entity));
    const category = String(input.category),
      source = String(input.source),
      scope = String(input.scope ?? '');
    const completeness = String(input.completeness ?? 'partial');
    const rawHash = hashOf(canonical(input.value));
    let hash = recentRoots.get(rawHash);
    if (!hash) {
      hash = blob(pack(input.value));
      recentRoots.set(rawHash, hash);
      if (recentRoots.size > 256) recentRoots.delete(recentRoots.keys().next().value!);
    }
    const completeRoster =
      category === 'members' &&
      completeness === 'complete' &&
      scope === '' &&
      key.startsWith('group:') &&
      (source === 'local' || source === 'online') &&
      Array.isArray(input.value)
        ? input.value
        : undefined;
    const at = Number(input.at ?? Date.now());
    if (source === 'legacy') {
      const imported = db
        .prepare(
          'SELECT id FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND hash=? AND first_at=?',
        )
        .get(key, category, source, scope, hash, at);
      if (imported) return imported.id;
    }
    const prev = db
      .prepare(
        'SELECT id,hash,effective_hash,completeness,first_at FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND first_at<=? ORDER BY first_at DESC,id DESC LIMIT 1',
      )
      .get(key, category, source, scope, at);
    const avatarHash = typeof input.avatarContentHash === 'string' ? input.avatarContentHash : null;
    const previousAvatarHash = prev
      ? db.prepare('SELECT hash FROM avatar_content WHERE version_id=?').get(prev.id!)?.hash
      : null;
    if (
      prev?.hash === hash &&
      prev.completeness === completeness &&
      at >= Number(prev.first_at) &&
      (!avatarHash || avatarHash === previousAvatarHash)
    ) {
      db.prepare('UPDATE versions SET last_at=MAX(last_at,?) WHERE id=?').run(at, prev.id!);
      if (completeRoster) saveObservedRoster(key, hash, completeRoster);
      return prev.id;
    }
    let effective =
      completeness === 'partial' && prev
        ? blob(pack(merge(versionValue(prev), input.value)))
        : hash;
    const id = Number(
      db
        .prepare(
          'INSERT INTO versions(entity,category,source,scope,completeness,hash,first_at,last_at,effective_hash) VALUES(?,?,?,?,?,?,?,?,?)',
        )
        .run(key, category, source, scope, completeness, hash, at, at, effective).lastInsertRowid,
    );
    if (avatarHash) db.prepare('INSERT INTO avatar_content VALUES(?,?)').run(id, avatarHash);
    // 失败重试可能补入较早观察；按时间重建后继投影，不改变各次原始回包。
    let cursorAt = at,
      cursorId = id;
    successors: while (true) {
      const followingRows = db
        .prepare(
          'SELECT id,hash,effective_hash,completeness,first_at FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (first_at>? OR (first_at=? AND id>?)) ORDER BY first_at,id LIMIT 128',
        )
        .all(key, category, source, scope, cursorAt, cursorAt, cursorId);
      for (const following of followingRows) {
        if (following.completeness !== 'partial') break successors;
        effective = blob(
          pack(merge(unpack(readBlob(effective)), unpack(readBlob(String(following.hash))))),
        );
        if (following.effective_hash === effective) break successors;
        db.prepare('UPDATE versions SET effective_hash=? WHERE id=?').run(effective, following.id!);
        cursorAt = Number(following.first_at);
        cursorId = Number(following.id);
      }
      if (followingRows.length < 128) break;
    }
    if (completeRoster) saveObservedRoster(key, hash, completeRoster);
    return id;
  }
  function version(id: number, key: string) {
    const row = db.prepare('SELECT * FROM versions WHERE id=? AND entity=?').get(id, entity(key));
    if (!row) throw new Error('历史版本不存在或不属于该对象');
    return versionWithContent(row);
  }
  function versionValue(row: Record<string, unknown>) {
    return unpack(readBlob(versionContentHash(row)));
  }
  function versionWithContent(row: Record<string, unknown>) {
    return {
      ...row,
      value: versionValue(row),
      ...(row.effective_hash && row.effective_hash !== row.hash
        ? { observedValue: unpack(readBlob(String(row.hash))) }
        : {}),
    };
  }
  const memberCategories = new Set([
    'members',
    'listMembersInGroup',
    'listLeftMembersInGroup',
    'listMembersByLevel',
    'getMemberInfo',
    'getMembersByUids',
    'getMembersByUins',
  ]);
  const indexGroupMember = db.prepare(`INSERT INTO group_member_history_latest VALUES(?,?,?,?,?,?)
    ON CONFLICT(entity,uid) DO UPDATE SET uin=excluded.uin,version_id=excluded.version_id,
      at=excluded.at,hash=excluded.hash
    WHERE (excluded.at,excluded.version_id)>=(group_member_history_latest.at,group_member_history_latest.version_id)`);
  type PackedMember = { a?: string[]; o?: Record<string, unknown> };
  const memberIndexCacheLimit = 8_192;
  let memberIndexCache:
    | {
        entity: string;
        through: number;
        identities: Map<string, { uid: string; uin: string } | null>;
        root?: { hash: string; value: PackedMember };
      }
    | undefined;
  function memberIdentity(packed: PackedMember) {
    const uid = packed.o?.uid ? unpack(packed.o.uid) : undefined;
    if (typeof uid !== 'string' || !/^u_[\w-]+$/.test(uid)) return null;
    const number = packed.o?.uin ? unpack(packed.o.uin) : undefined;
    const uin = String(
      (number as { $type?: string; value?: string } | null)?.$type === 'bigint'
        ? (number as { value: string }).value
        : (number ?? ''),
    );
    return /^[1-9]\d*$/.test(uin) ? { uid, uin } : null;
  }
  function indexGroupMemberPage(key: string, through: number) {
    if (memberIndexCache?.entity !== key || memberIndexCache.through !== through) {
      memberIndexCache = { entity: key, through, identities: new Map() };
    }
    const cache = memberIndexCache;
    const cursor = db
      .prepare('SELECT * FROM group_member_history_progress WHERE entity=?')
      .get(key);
    const versionId = Number(cursor?.version_id ?? 0);
    const offset = Number(cursor?.row_offset ?? 0);
    const versions = db
      .prepare(`SELECT id,category,first_at,hash FROM versions
      WHERE entity=? AND id>=? AND id<=? ORDER BY id LIMIT 17`)
      .all(key, versionId + (offset ? 0 : 1), through);
    let indexed = 0;
    let lastId = versionId;
    let nextOffset = 0;
    const started = performance.now();
    for (const row of versions.slice(0, 16)) {
      const id = Number(row.id);
      const firstOffset = id === versionId ? offset : 0;
      if (memberCategories.has(String(row.category))) {
        const hash = String(row.hash);
        const root =
          cache.root?.hash === hash ? cache.root.value : (readBlob(hash) as PackedMember);
        const hashes = root.a ?? (root.o ? [hash] : []);
        cache.root = hashes.length <= memberIndexCacheLimit ? { hash, value: root } : undefined;
        for (let index = firstOffset; index < hashes.length; index++) {
          if (index > firstOffset && (indexed >= 256 || performance.now() - started >= 8)) {
            nextOffset = index;
            break;
          }
          const memberHash = hashes[index]!;
          let member = cache.identities.get(memberHash);
          if (member === undefined) {
            member = memberIdentity(root.a ? (readBlob(memberHash) as PackedMember) : root);
            cache.identities.set(memberHash, member);
            if (cache.identities.size > memberIndexCacheLimit)
              cache.identities.delete(cache.identities.keys().next().value!);
          }
          indexed++;
          if (member)
            indexGroupMember.run(key, member.uid, member.uin, id, Number(row.first_at), memberHash);
        }
      }
      if (nextOffset) {
        lastId = id;
        break;
      }
      lastId = id;
      if (indexed >= 256 || performance.now() - started >= 8) break;
    }
    if (lastId !== versionId || nextOffset !== offset)
      db.prepare('INSERT OR REPLACE INTO group_member_history_progress VALUES(?,?,?)').run(
        key,
        lastId,
        nextOffset,
      );
    const more = nextOffset > 0 || versions.some((row) => Number(row.id) > lastId);
    if (!more) memberIndexCache = undefined;
    return more;
  }
  function dispatch(method: string, input: Record<string, unknown>): unknown {
    if (method === 'groupMemberIndexTarget') {
      const key = String(input.entity);
      const latest = Number(
        db.prepare('SELECT MAX(id) AS id FROM versions WHERE entity=?').get(key)?.id ?? 0,
      );
      const cursor = db
        .prepare('SELECT version_id,row_offset FROM group_member_history_progress WHERE entity=?')
        .get(key);
      return latest > Number(cursor?.version_id ?? 0) || Number(cursor?.row_offset ?? 0) > 0
        ? latest
        : 0;
    }
    if (method === 'indexGroupMembers')
      return indexGroupMemberPage(String(input.entity), Number(input.through));
    if (method === 'groupMembersByIdentity') {
      const key = String(input.entity);
      const query = input.byUin
        ? db.prepare(
            'SELECT hash FROM group_member_history_latest WHERE entity=? AND uin=? ORDER BY at DESC,version_id DESC LIMIT 1',
          )
        : db.prepare('SELECT hash FROM group_member_history_latest WHERE entity=? AND uid=?');
      return (input.identities as string[]).flatMap((identity) => {
        const row = query.get(key, identity);
        return row ? [unpack(readBlob(String(row.hash)))] : [];
      });
    }
    if (method === 'fieldAvatarCandidates') {
      const key = entity(String(input.entity));
      const cursor = Number(
        db.prepare("SELECT cursor FROM field_progress WHERE entity=? AND member_uid=''").get(key)
          ?.cursor ?? 0,
      );
      const urls = new Set<string>();
      for (const row of db
        .prepare(
          'SELECT p.url FROM avatar_pending p JOIN versions v ON v.id=p.version_id WHERE v.entity=? LIMIT 100',
        )
        .all(key))
        urls.add(String(row.url));
      for (const row of db
        .prepare(
          'SELECT id,category,hash FROM versions WHERE entity=? AND id>? ORDER BY id LIMIT 100',
        )
        .all(key, cursor)) {
        if (db.prepare('SELECT 1 FROM avatar_content WHERE version_id=?').get(row.id!)) continue;
        for (const [field, value] of projectFields(String(row.category), () =>
          unpack(readBlob(String(row.hash))),
        ))
          if (field === 'avatar' && typeof value === 'string' && /^https?:\/\//i.test(value))
            urls.add(value);
      }
      return [...urls];
    }
    if (method === 'fieldSummary') {
      const key = entity(String(input.entity));
      const uid = String(input.memberUid ?? '');
      const peer = uid ? entity(`friend:${uid}`) : key;
      if (!uid && Object.keys((input.avatarHashes ?? {}) as object).length) {
        let rebuild = false;
        for (const row of db
          .prepare(
            'SELECT p.version_id,p.url FROM avatar_pending p JOIN versions v ON v.id=p.version_id WHERE v.entity=? AND p.url IN (SELECT key FROM json_each(?)) LIMIT 100',
          )
          .all(key, JSON.stringify(input.avatarHashes))) {
          const hash = (input.avatarHashes as Record<string, string> | undefined)?.[
            String(row.url)
          ];
          if (!hash) continue;
          db.prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)').run(row.version_id!, hash);
          db.prepare('DELETE FROM avatar_pending WHERE version_id=?').run(row.version_id!);
          rebuild = true;
        }
        if (rebuild) {
          db.prepare("DELETE FROM field_progress WHERE entity=? AND member_uid=''").run(key);
          db.prepare("DELETE FROM field_versions WHERE entity=? AND member_uid=''").run(key);
          db.prepare("DELETE FROM field_changed WHERE entity=? AND member_uid=''").run(key);
        }
      }
      const cursor = Number(
        db
          .prepare('SELECT cursor FROM field_progress WHERE entity=? AND member_uid=?')
          .get(key, uid)?.cursor ?? 0,
      );
      const rows = db
        .prepare(
          'SELECT id,category,source,scope,hash,first_at,last_at FROM versions WHERE entity IN (?,?) AND id>? ORDER BY id LIMIT 100',
        )
        .all(key, peer, cursor);
      const previous = db.prepare(
        'SELECT f.version_id,f.value,a.hash AS avatar_hash FROM field_versions f LEFT JOIN avatar_content a ON a.version_id=f.version_id WHERE entity=? AND member_uid=? AND field=? AND stream=? ORDER BY f.version_id DESC LIMIT 1',
      );
      const insert = db.prepare('INSERT INTO field_versions VALUES(?,?,?,?,?,?,?,?)');
      const touch = db.prepare(
        'UPDATE field_versions SET last_at=? WHERE entity=? AND member_uid=? AND field=? AND version_id=?',
      );
      const changed = db.prepare('INSERT OR IGNORE INTO field_changed VALUES(?,?,?)');
      for (const row of rows) {
        const stream = JSON.stringify([row.source]);
        for (const [field, value] of projectFields(
          String(row.category),
          () => unpack(readBlob(String(row.hash))),
          uid,
          key.startsWith('group:') ? key.slice(6) : '',
        )) {
          let avatarHash: string | undefined;
          if (field === 'avatar') {
            avatarHash = db
              .prepare('SELECT hash FROM avatar_content WHERE version_id=?')
              .get(row.id!)?.hash as string | undefined;
            avatarHash ??= (input.avatarHashes as Record<string, string> | undefined)?.[
              String(value)
            ];
            if (!avatarHash) {
              if (typeof value === 'string' && /^https?:\/\//i.test(value))
                db.prepare('INSERT OR IGNORE INTO avatar_pending VALUES(?,?)').run(row.id!, value);
              continue;
            }
            db.prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)').run(row.id!, avatarHash);
          }
          const old = previous.get(key, uid, field, stream);
          const text = canonical(
            old &&
              (['birthday', 'region'].includes(field) ||
                (field === 'labels' && key.startsWith('group:')))
              ? merge(JSON.parse(String(old.value)), value)
              : value,
          );
          if (old && (field === 'avatar' ? old.avatar_hash === avatarHash : old.value === text))
            touch.run(Number(row.last_at), key, uid, field, Number(old.version_id));
          else {
            insert.run(
              key,
              uid,
              field,
              stream,
              Number(row.id),
              Number(row.first_at),
              Number(row.last_at),
              text,
            );
            if (old) changed.run(key, uid, field);
          }
        }
      }
      const next = Number(rows.at(-1)?.id ?? cursor);
      db.prepare('INSERT OR REPLACE INTO field_progress VALUES(?,?,?)').run(key, uid, next);
      const fields = db
        .prepare('SELECT field FROM field_changed WHERE entity=? AND member_uid=? ORDER BY field')
        .all(key, uid)
        .map((row) => String(row.field));
      if (
        !uid &&
        !fields.includes('avatar') &&
        Number(
          db
            .prepare(
              "SELECT COUNT(DISTINCT a.hash) AS n FROM field_versions f JOIN avatar_content a ON a.version_id=f.version_id WHERE f.entity=? AND f.member_uid='' AND f.field='avatar'",
            )
            .get(key)?.n ?? 0,
        ) > 1
      )
        fields.push('avatar');
      fields.sort();
      return {
        fields,
        pending: Boolean(
          db
            .prepare('SELECT 1 FROM versions WHERE entity IN (?,?) AND id>? LIMIT 1')
            .get(key, peer, next),
        ),
      };
    }
    if (method === 'fieldVersions') {
      const key = entity(String(input.entity));
      const uid = String(input.memberUid ?? '');
      const limit = Number(input.limit ?? 30);
      const rows = db
        .prepare(
          `WITH ordered AS (
            SELECT f.*,COALESCE(a.hash,f.value) AS identity,
              LAG(COALESCE(a.hash,f.value)) OVER (ORDER BY f.first_at,f.version_id) AS previous
            FROM field_versions f LEFT JOIN avatar_content a ON f.field='avatar' AND a.version_id=f.version_id
            WHERE entity=? AND member_uid=? AND field=?
          ), runs AS (
            SELECT *,SUM(CASE WHEN identity=previous THEN 0 ELSE 1 END)
              OVER (ORDER BY first_at,version_id) AS run FROM ordered
          ), grouped AS (
            SELECT MIN(version_id) AS id,MIN(first_at) AS first_at,MAX(last_at) AS last_at,value FROM runs GROUP BY run
          ) SELECT id,first_at,last_at,value FROM grouped
          WHERE first_at<COALESCE((SELECT first_at FROM grouped WHERE id=?),?)
            OR (first_at=(SELECT first_at FROM grouped WHERE id=?) AND id<?)
          ORDER BY first_at DESC,id DESC LIMIT ?`,
        )
        .all(
          key,
          uid,
          String(input.field),
          Number(input.before ?? 0),
          Number.MAX_VALUE,
          Number(input.before ?? 0),
          Number(input.before ?? Number.MAX_SAFE_INTEGER),
          limit + 1,
        );
      return {
        rows: rows.slice(0, limit).map((row) => ({ ...row, value: JSON.parse(String(row.value)) })),
        nextBefore: rows.length > limit ? Number(rows[limit - 1]?.id) : null,
      };
    }
    if (method === 'importMetrics') {
      for (const [key, fields] of Object.entries(input.rows as Record<string, unknown>)) {
        if (
          !/^(friend|group):[\w-]+$/.test(key) ||
          !fields ||
          typeof fields !== 'object' ||
          Array.isArray(fields)
        )
          throw new Error('旧指标对象格式错误');
        for (const cell of Object.values(fields)) {
          if (
            !cell ||
            typeof cell !== 'object' ||
            Array.isArray(cell) ||
            !Number.isFinite(Reflect.get(cell, 'attemptedAt')) ||
            !['ready', 'failed', 'stale'].includes(Reflect.get(cell, 'state'))
          )
            throw new Error('旧指标字段格式错误');
        }
      }
      dispatch('projection', { rows: input.rows, insertOnly: true });
      for (const [key, fields] of Object.entries(
        input.rows as Record<string, Record<string, { updatedAt?: number; attemptedAt?: number }>>,
      )) {
        for (const [metric, cell] of Object.entries(fields)) {
          const value = encode(cell);
          const id = Number(
            observe({
              entity: key,
              category: `metric.${metric}`,
              source: 'legacy',
              completeness: 'complete',
              value,
              at: cell.updatedAt ?? cell.attemptedAt ?? input.at,
            }),
          );
          const restored = version(id, key);
          if (canonical(restored.observedValue ?? restored.value) !== canonical(value))
            throw new Error('旧指标迁移校验失败');
        }
      }
      return null;
    }
    if (method === 'batch') {
      for (const pair of (input.links ?? []) as Array<{ uid: string; uin: string }>)
        link(pair.uid, pair.uin);
      return (input.observations as Record<string, unknown>[]).map((observation) =>
        observe(input.raw ? { ...observation, value: encode(observation.value) } : observation),
      );
    }
    if (method === 'observe') return observe(input);
    if (method === 'link') return link(String(input.uid), String(input.uin));
    if (method === 'list') {
      const before = Number(
        db
          .prepare('SELECT first_at FROM versions WHERE id=? AND entity=?')
          .get(Number(input.before ?? 0), entity(String(input.entity)))?.first_at ??
          Number.MAX_VALUE,
      );
      const rows = db
        .prepare(`SELECT id,category,source,scope,completeness,first_at,last_at FROM versions
        WHERE entity=? AND (first_at<? OR (first_at=? AND id<?)) AND (?='' OR category=?) ORDER BY first_at DESC,id DESC LIMIT ?`)
        .all(
          entity(String(input.entity)),
          before,
          before,
          Number(input.before ?? Number.MAX_SAFE_INTEGER),
          String(input.category ?? ''),
          String(input.category ?? ''),
          Number(input.limit ?? 30) + 1,
        );
      const more = rows.length > Number(input.limit ?? 30);
      if (more) rows.pop();
      return { rows, nextBefore: more ? rows.at(-1)?.id : null };
    }
    if (method === 'version') return version(Number(input.id), String(input.entity));
    if (method === 'latest') {
      const completeness = String(input.completeness ?? '');
      const row = latestVersion.get(
        entity(String(input.entity)),
        String(input.category),
        String(input.source),
        String(input.scope ?? ''),
        completeness,
        completeness,
      );
      return row ? versionWithContent(row) : null;
    }
    if (method === 'latestGroupRoster')
      return latestGroupRoster(entity(`group:${String(input.code)}`));
    if (method === 'groups')
      return db
        .prepare(
          "SELECT DISTINCT entity FROM versions WHERE category='members' AND completeness='complete' AND entity LIKE 'group:%'",
        )
        .all()
        .map((row) => String(row.entity).slice(6));
    if (method === 'categories')
      return db
        .prepare('SELECT DISTINCT category FROM versions WHERE entity=? ORDER BY category')
        .all(entity(String(input.entity)))
        .map((row) => String(row.category));
    if (method === 'previous') {
      const row = db
        .prepare('SELECT * FROM versions WHERE id=? AND entity=?')
        .get(Number(input.id), entity(String(input.entity)));
      if (!row) throw new Error('历史版本不存在');
      const prev = db
        .prepare(
          'SELECT id FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (first_at<? OR (first_at=? AND id<?)) ORDER BY first_at DESC,id DESC LIMIT 1',
        )
        .get(
          row.entity!,
          row.category!,
          row.source!,
          row.scope!,
          row.first_at!,
          row.first_at!,
          row.id!,
        );
      return prev ? version(Number(prev.id), String(input.entity)) : null;
    }
    if (method === 'projection') {
      const get = db.prepare('SELECT data FROM projections WHERE key=?');
      for (const [key, value] of Object.entries(input.rows as Record<string, unknown>)) {
        if (input.insertOnly && get.get(key)) continue;
        const row = encode(value) as Record<string, Record<string, unknown>>;
        for (const cell of Object.values(row)) {
          if (
            cell &&
            typeof cell === 'object' &&
            Object.hasOwn(cell, 'value') &&
            canonical(cell.value).length > 96
          )
            cell.value = { $historyValue: blob(pack(cell.value)) };
        }
        const data = canonical(row);
        if (get.get(key)?.data !== data)
          db.prepare('INSERT OR REPLACE INTO projections VALUES(?,?)').run(key, data);
      }
      if (input.replace) {
        const keys = new Set(Object.keys(input.rows as object));
        for (const row of db.prepare('SELECT key FROM projections').all())
          if (!keys.has(String(row.key)))
            db.prepare('DELETE FROM projections WHERE key=?').run(row.key!);
      }
      return null;
    }
    if (method === 'projections')
      return Object.fromEntries(
        db
          .prepare('SELECT key,data FROM projections')
          .all()
          .map((row) => {
            const data = JSON.parse(String(row.data));
            for (const cell of Object.values(data) as Array<Record<string, unknown>>) {
              if (
                cell?.value &&
                typeof cell.value === 'object' &&
                Reflect.has(cell.value, '$historyValue')
              )
                cell.value = unpack(readBlob(String(Reflect.get(cell.value, '$historyValue'))));
            }
            return [row.key, data];
          }),
      );
    if (method === 'migrated')
      return (
        db.prepare('SELECT hash FROM migrations WHERE path=?').get(String(input.path))?.hash ===
        input.hash
      );
    if (method === 'migration')
      return db
        .prepare('INSERT OR REPLACE INTO migrations VALUES(?,?)')
        .run(String(input.path), String(input.hash)).changes;
    if (method === 'status') {
      const size = (suffix: string) => {
        try {
          return statSync(workerData.path + suffix).size;
        } catch {
          return 0;
        }
      };
      return {
        versions: db.prepare('SELECT COUNT(*) AS n FROM versions').get()!.n,
        contents: db.prepare('SELECT COUNT(*) AS n FROM content').get()!.n,
        bytes: size('') + size('-wal') + size('-shm'),
      };
    }
    if (method === 'flush') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return null;
    }
    throw new Error('未知历史查询');
  }
  parentPort!.on(
    'message',
    (message: { id: number; method: string; input: Record<string, unknown> }) => {
      const indexing = message.method === 'indexGroupMembers';
      try {
        if (message.method === 'close') {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          db.exec('PRAGMA incremental_vacuum(128)');
          db.close();
          parentPort!.postMessage({ id: message.id, value: null });
          parentPort!.close();
          return;
        }
        const transactional = [
          'observe',
          'batch',
          'link',
          'projection',
          'migration',
          'importMetrics',
          'fieldSummary',
          'indexGroupMembers',
        ].includes(message.method);
        // 后台索引遇到写锁时由调用方让出 worker，再重试同一页。
        if (indexing) db.exec('PRAGMA busy_timeout=0');
        if (transactional) db.exec('BEGIN IMMEDIATE');
        try {
          const value = dispatch(message.method, message.input);
          if (transactional) db.exec('COMMIT');
          parentPort!.postMessage({ id: message.id, value });
        } catch (error) {
          if (transactional) db.exec('ROLLBACK');
          recentRoots.clear();
          knownLinks.clear();
          throw error;
        }
      } catch (error) {
        if (indexing) {
          const sqliteCode = Number((error as { errcode?: number } | null)?.errcode) & 0xff;
          if (sqliteCode === 5 || sqliteCode === 6) {
            parentPort!.postMessage({ id: message.id, value: 'busy' });
            return;
          }
          memberIndexCache = undefined;
        }
        parentPort!.postMessage({
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (indexing) db.exec(defaultBusyTimeout);
      }
    },
  );
}
