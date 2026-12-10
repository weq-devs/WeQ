import { parsePokeParties, type AtElement, type Element, POKE_DETAILED_ID } from '@weq/codec';
import type {
  GroupAtMeTop,
  GroupEchoLongest,
  GroupInteractionTally,
  GroupTargetTop,
} from './types';
import { decodeBody } from './util';

export type RawInteractionRow = {
  senderUid: string;
  senderUin: bigint;
  body: Uint8Array;
};

export type RawSentSpeechRow = {
  sendTime: bigint;
  body: Uint8Array;
};

/** 复读回合最少条数：用户口径「重复超过 3 次」，即第 4 条起算。 */
const ECHO_AT_LEAST_COUNT = 4;
/** 页面展示的复读正文最长保留长度；匹配签名始终用完整正文，只在落盘时截断。 */
const ECHO_TEXT_KEEP = 72;

type PersonAgg = {
  targetUid: string;
  targetUin: string;
  total: number;
  groups: Map<string, number>;
  names: Map<string, number>;
};

type EchoRun = {
  sig: string;
  count: number;
  participants: Set<string>;
  mine: boolean;
};

function visibleText(elements: Element[]): string {
  let text = '';
  for (const element of elements) {
    if (element.kind === 'text' || element.kind === 'at') {
      text += element.textContent ?? '';
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function isPersonMention(at: AtElement): boolean {
  if (String(at.atMentionMask ?? '') !== '') return false;
  return !/全体|all/i.test(String(at.textContent ?? ''));
}

function numStr(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return '';
  try {
    const n = BigInt(text);
    return n > 0n ? String(n) : '';
  } catch {
    return '';
  }
}

function bumpTarget(
  map: Map<string, PersonAgg>,
  input: {
    groupCode: string;
    targetUid: string;
    targetUin: string;
    name: string;
  },
): void {
  const { groupCode, targetUid, targetUin, name } = input;
  if (targetUid === '' && targetUin === '') return;
  const key = targetUid || `uin:${targetUin}`;
  let agg = map.get(key);
  if (!agg) {
    agg = {
      targetUid,
      targetUin,
      total: 0,
      groups: new Map(),
      names: new Map(),
    };
    map.set(key, agg);
  }
  agg.total += 1;
  agg.groups.set(groupCode, (agg.groups.get(groupCode) ?? 0) + 1);
  const cleanName = name.replace(/\s+/g, ' ').trim();
  if (cleanName) {
    agg.names.set(cleanName, (agg.names.get(cleanName) ?? 0) + 1);
  }
}

function pickTargetTop(map: Map<string, PersonAgg>): GroupTargetTop | null {
  let bestKey = '';
  let best: PersonAgg | null = null;
  for (const [key, agg] of map) {
    if (!best || agg.total > best.total || (agg.total === best.total && key < bestKey)) {
      best = agg;
      bestKey = key;
    }
  }
  if (!best) return null;

  let groupCode = '';
  let groupCount = 0;
  for (const [code, count] of best.groups) {
    if (count > groupCount || (count === groupCount && code < groupCode)) {
      groupCode = code;
      groupCount = count;
    }
  }

  let displayName = '';
  let nameCount = 0;
  for (const [name, count] of best.names) {
    if (count > nameCount || (count === nameCount && name < displayName)) {
      displayName = name;
      nameCount = count;
    }
  }

  return {
    targetUid: best.targetUid,
    targetUin: best.targetUin,
    groupCode,
    count: best.total,
    displayName,
  };
}

function pickAtMeTop(map: Map<string, number>): GroupAtMeTop | null {
  let top: GroupAtMeTop | null = null;
  for (const [groupCode, count] of map) {
    if (!top || count > top.count || (count === top.count && groupCode < top.groupCode)) {
      top = { groupCode, count };
    }
  }
  return top;
}

export type NativePokeEvent = {
  groupCode: string;
  actionInitiator?: { uid: string; nickname: string } | null;
  actionTarget?: { uid: string; nickname: string } | null;
  actionAttributes?: Array<{ key: string; value: string }>;
  grayTipXmlContent?: string;
  tipJson?: string;
};

/** 对原生扫描回传的少量戳一戳原始灰条复用 `parsePokeParties` 聚合方向与冠军。 */
export function tallyPokeEvents(
  events: readonly NativePokeEvent[],
  opts: { senderUid?: string; selfUin?: bigint },
): Pick<GroupInteractionTally, 'poke' | 'pokeMe'> {
  const selfUid = String(opts.senderUid ?? '').trim();
  const selfUin = opts.selfUin !== undefined && opts.selfUin > 0n ? opts.selfUin : 0n;
  const pokeTargets = new Map<string, PersonAgg>();
  const pokeMeTargets = new Map<string, PersonAgg>();
  let pokeTotal = 0;
  let pokeMeTotal = 0;

  for (const event of events) {
    const parties = parsePokeParties({
      actionInitiator: event.actionInitiator ?? undefined,
      actionTarget: event.actionTarget ?? undefined,
      actionAttributes: event.actionAttributes,
      grayTipXmlContent: event.grayTipXmlContent,
      tipJson: event.tipJson,
    });
    const iAmInitiator =
      (selfUid !== '' && parties.initiatorUid === selfUid) ||
      (selfUin > 0n && parties.initiatorUin !== '' && parties.initiatorUin === String(selfUin));
    const targetIsMe =
      (selfUid !== '' && parties.targetUid === selfUid) ||
      (selfUin > 0n && parties.targetUin !== '' && parties.targetUin === String(selfUin));
    if (iAmInitiator && !targetIsMe) {
      pokeTotal += 1;
      if (parties.targetUid !== '' || parties.targetUin !== '') {
        bumpTarget(pokeTargets, {
          groupCode: event.groupCode,
          targetUid: parties.targetUid,
          targetUin: parties.targetUin,
          name: parties.targetName,
        });
      }
    } else if (targetIsMe && !iAmInitiator) {
      pokeMeTotal += 1;
      if (parties.initiatorUid !== '' || parties.initiatorUin !== '') {
        bumpTarget(pokeMeTargets, {
          groupCode: event.groupCode,
          targetUid: parties.initiatorUid,
          targetUin: parties.initiatorUin,
          name: parties.initiatorName,
        });
      }
    }
  }
  return {
    poke: { total: pokeTotal, top: pickTargetTop(pokeTargets) },
    pokeMe: { total: pokeMeTotal, top: pickTargetTop(pokeMeTargets) },
  };
}

/**
 * 纯内存群聊互动聚合器（@、戳一戳、复读）。主线程直跑与 Worker 线程共用同一实现。
 */
export function createGroupInteractionAggregator(opts: { senderUid?: string; selfUin?: bigint }) {
  const selfUid = String(opts.senderUid ?? '').trim();
  const selfUin = opts.selfUin !== undefined && opts.selfUin > 0n ? opts.selfUin : 0n;

  const pokeTargets = new Map<string, PersonAgg>();
  const pokeMeTargets = new Map<string, PersonAgg>();
  const atTargets = new Map<string, PersonAgg>();
  const atMeGroups = new Map<string, number>();
  const atMeSenders = new Set<string>();
  let pokeTotal = 0;
  let pokeMeTotal = 0;
  let atTotal = 0;
  const echo = {
    runs: 0,
    messages: 0,
    participatedRuns: 0,
    mineLongest: null as GroupEchoLongest | null,
    longest: null as GroupEchoLongest | null,
  };

  function processGroup(groupCode: string, rows: readonly RawInteractionRow[]): void {
    let current: EchoRun | null = null;
    const finalize = (): void => {
      if (!current || current.count < ECHO_AT_LEAST_COUNT) return;
      if (current.participants.size < 2) return;
      echo.runs += 1;
      echo.messages += current.count;
      const entry = {
        groupCode,
        count: current.count,
        text: current.sig.slice(0, ECHO_TEXT_KEEP),
      };
      const beats = (champion: GroupEchoLongest | null): boolean =>
        !champion ||
        current!.count > champion.count ||
        (current!.count === champion.count &&
          `${groupCode}:${current!.sig}` < `${champion.groupCode}:${champion.text}`);
      if (beats(echo.longest)) echo.longest = entry;
      if (current.mine) {
        echo.participatedRuns += 1;
        if (beats(echo.mineLongest)) echo.mineLongest = entry;
      }
    };

    for (const row of rows) {
      const { senderUid, senderUin, body } = row;
      const mine =
        (selfUid !== '' && senderUid === selfUid) ||
        (selfUin > 0n && senderUin === selfUin && (selfUid === '' || senderUid === ''));
      const elements = decodeBody(body);

      for (const element of elements) {
        if (element.kind === 'grayTipPoke' || element.kind === 'grayTipXml') {
          const detail = element.kind === 'grayTipPoke' ? element.detailedId : element.detailId;
          if (detail !== POKE_DETAILED_ID) continue;
          const parties = parsePokeParties(element);
          const iAmInitiator =
            (selfUid !== '' && parties.initiatorUid === selfUid) ||
            (selfUin > 0n &&
              parties.initiatorUin !== '' &&
              parties.initiatorUin === String(selfUin));
          const targetIsMe =
            (selfUid !== '' && parties.targetUid === selfUid) ||
            (selfUin > 0n && parties.targetUin !== '' && parties.targetUin === String(selfUin));
          if (iAmInitiator && !targetIsMe) {
            pokeTotal += 1;
            if (parties.targetUid !== '' || parties.targetUin !== '') {
              bumpTarget(pokeTargets, {
                groupCode,
                targetUid: parties.targetUid,
                targetUin: parties.targetUin,
                name: parties.targetName,
              });
            }
          } else if (targetIsMe && !iAmInitiator) {
            pokeMeTotal += 1;
            if (parties.initiatorUid !== '' || parties.initiatorUin !== '') {
              bumpTarget(pokeMeTargets, {
                groupCode,
                targetUid: parties.initiatorUid,
                targetUin: parties.initiatorUin,
                name: parties.initiatorName,
              });
            }
          }
          continue;
        }
        if (element.kind !== 'at') continue;

        const at = element as AtElement;
        const targetUid = String(at.atTargetUid ?? '');
        const targetUin = numStr(at.textEncodingFlag);
        const name = String(at.textContent ?? '')
          .replace(/^@/, '')
          .trim();

        if (mine && isPersonMention(at)) {
          if (selfUid !== '' && targetUid === selfUid) continue;
          if (selfUid === '' && targetUin !== '' && Number(targetUin) === Number(selfUin)) {
            continue;
          }
          atTotal += 1;
          bumpTarget(atTargets, { groupCode, targetUid, targetUin, name });
          continue;
        }

        const hitMe =
          (selfUid !== '' && targetUid !== '' && targetUid === selfUid) ||
          (selfUid === '' &&
            selfUin > 0n &&
            targetUin !== '' &&
            Number(targetUin) === Number(selfUin));
        if (!mine && hitMe && isPersonMention(at)) {
          atMeGroups.set(groupCode, (atMeGroups.get(groupCode) ?? 0) + 1);
          const sender = senderUid || (senderUin > 0n ? `uin:${senderUin}` : '');
          if (sender) atMeSenders.add(sender);
        }
      }

      const sig = visibleText(elements);
      if (!sig) continue;
      const participant = senderUid || (senderUin > 0n ? `uin:${senderUin}` : '');
      if (current && current.sig === sig) {
        current.count += 1;
        current.participants.add(participant);
        if (mine) current.mine = true;
        continue;
      }
      finalize();
      current = {
        sig,
        count: 1,
        participants: new Set([participant]),
        mine,
      };
    }
    finalize();
  }

  function finish(): GroupInteractionTally {
    return {
      poke: { total: pokeTotal, top: pickTargetTop(pokeTargets) },
      pokeMe: { total: pokeMeTotal, top: pickTargetTop(pokeMeTargets) },
      at: { total: atTotal, distinct: atTargets.size, top: pickTargetTop(atTargets) },
      atMe: {
        total: [...atMeGroups.values()].reduce((sum, count) => sum + count, 0),
        distinct: atMeSenders.size,
        topGroup: pickAtMeTop(atMeGroups),
      },
      echo,
    };
  }

  return { processGroup, finish };
}
