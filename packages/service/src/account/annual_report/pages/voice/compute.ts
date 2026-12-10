import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PageAvailability, ReportPageDefinition } from '../../types';
import { isAllTimeYear, reportYearUnixRange } from '../../time';
import { cleanFaceName, createVoiceAggregator, type VoiceAggregateSummary } from './aggregate';
import type { VoiceFaceFavorite, VoicePageData } from './types';

/**
 * 我的话 —— 把「你这一年说了什么」浓缩成三件东西：
 *
 *  1. 口头禅：正文分词里最常出现的那个词（数据主角，占住整页视觉）；
 *  2. 系统表情：QQ 自带 face 元素里用得最多的前几名（第一名画得最大）；
 *  3. 自定义表情：pic 元素里重复得最多的那张图。
 *
 * 词云不单独算 —— 它就是 top words 的分母，页面把它们散成背景。
 * 这是年度报告里唯一必须逐条解 40800 的页面：问的是「说过什么」，
 * 只看元数据给不出答案。
 */
export const voicePage: ReportPageDefinition<VoicePageData> = {
  manifest: {
    id: 'voice',
    title: '我的话',
    description: '说得最烫的那句口头禅，最常蹦出来的那张脸。',
    order: 13,
    version: '0.1.0',
    apiVersion: 1,
    category: '自己',
    enabledByDefault: true,
  },
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const counts = await q.overview.countByDirection(startSec, endSec);
    const hasSent = counts.c2cSent + counts.groupSent > 0;
    return {
      available: hasSent,
      reason: hasSent
        ? undefined
        : isAllTimeYear(year)
          ? '这段时间你没有发出过消息'
          : '这一年你没有发出过消息',
    };
  },
  compute: async ({ year, q, signal }) => {
    const { startSec, endSec } = reportYearUnixRange(year);
    let summary: VoiceAggregateSummary;
    if (q.speech.summarizeVoice) {
      summary = await q.speech.summarizeVoice(startSec, endSec, signal);
    } else {
      const agg = createVoiceAggregator();
      let processed = 0;
      let deadline = performance.now() + 8;
      for await (const rows of q.speech.sentBatches(startSec, endSec)) {
        for (const row of rows) {
          if ((++processed & 63) === 0 && performance.now() >= deadline) {
            await yieldToEventLoop(undefined, { signal });
            deadline = performance.now() + 8;
          }
          agg.addDecodedRow(row.sendTime, row.elements);
        }
      }
      summary = agg.finish();
    }

    const resolved = await q.emoji.names(summary.faceTop.map((item) => item.faceId));
    const faces: VoiceFaceFavorite[] = summary.faceTop.map(({ faceId, count, fallbackName }) => ({
      faceId,
      name: cleanFaceName(resolved[faceId]) || fallbackName || `表情 ${faceId}`,
      count,
    }));

    return {
      year,
      sentTotal: summary.sentTotal,
      textMessages: summary.textMessages,
      word: summary.word,
      cloud: summary.cloud,
      faces,
      faceTotal: summary.faceTotal,
      pic: summary.pic,
      picTotal: summary.picTotal,
    };
  },
};
