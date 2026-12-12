// @ts-nocheck
import { EmptyState } from './EmptyState';
import * as timeFormat from '@weq/time';
/**
 * Shared analytics visualisations used by both the group (GroupAnalyticsDialog)
 * and private-chat (BuddyAnalyticsDialog) analysis pages:
 *   - HourlyBarChart      — 24-hour activity bars
 *   - ContributionHeatmap — GitHub-style daily heatmap (绿墙), full trailing year
 *   - WordCloud           — canvas-measured spiral layout, Chinese-friendly
 */

import { Loader2, CalendarDays } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../im-template/template/classNames';
import { formatNumber, ACCENT } from './analyticsCharts.shared';
import '../styles/group-media.css';

export interface DailyActivityItem {
  date: string;
  count: number;
}

export interface WordCloudItem {
  word: string;
  count: number;
}

/* ------------------------------------------------------------------ */
/* Donut chart (SVG, no deps) + legend                                 */
/* ------------------------------------------------------------------ */

export interface DonutSegment {
  label: string;
  value: number;
  color: string;
}

export function DonutChart({
  segments,
  size = 132,
  thickness = 20,
  centerLabel,
  centerSub,
  stack = false,
}: {
  segments: DonutSegment[];
  size?: number;
  thickness?: number;
  centerLabel?: string;
  centerSub?: string;
  /** Stack the legend below the ring (centered) instead of beside it. */
  stack?: boolean;
}) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const cx = size / 2;
  let acc = 0;

  return (
    <div className={cn('ba-donut', stack && 'ba-donut-stack')}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="ba-donut-svg">
        <circle
          cx={cx}
          cy={cx}
          r={radius}
          fill="none"
          stroke="var(--weq-bg-elevated)"
          strokeWidth={thickness}
        />
        {total > 0 &&
          segments.map((s) => {
            if (s.value <= 0) return null;
            const dash = (s.value / total) * circumference;
            const node = (
              <circle
                key={`${s.label}-${s.color}`}
                cx={cx}
                cy={cx}
                r={radius}
                fill="none"
                stroke={s.color}
                strokeWidth={thickness}
                strokeDasharray={`${dash} ${circumference - dash}`}
                strokeDashoffset={-acc}
                transform={`rotate(-90 ${cx} ${cx})`}
              />
            );
            acc += dash;
            return node;
          })}
        {centerLabel ? (
          <text textAnchor="middle">
            <tspan x={cx} y={cx - (centerSub ? 4 : -2)} className="ba-donut-center-main">
              {centerLabel}
            </tspan>
            {centerSub ? (
              <tspan x={cx} y={cx + 15} className="ba-donut-center-sub">
                {centerSub}
              </tspan>
            ) : null}
          </text>
        ) : null}
      </svg>
      <div className="ba-donut-legend">
        {segments.map((s) => {
          const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
          return (
            <div className="ba-donut-legend-item" key={`${s.label}-${s.color}`}>
              <span className="ba-donut-dot" style={{ background: s.color }} />
              <span className="ba-donut-lbl">{s.label}</span>
              <span className="ba-donut-val">
                <span className="weq-number weq-number-inherit">{formatNumber(s.value)}</span> ·{' '}
                <span className="weq-number weq-number-inherit">{pct}</span>%
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 24-hour bar chart                                                   */
/* ------------------------------------------------------------------ */

export function HourlyBarChart({
  data,
  color = ACCENT,
}: {
  data: Record<number, number>;
  color?: string;
}) {
  const max = Math.max(...Object.values(data), 1);
  return (
    <div className="ga-bar-chart">
      {Array.from({ length: 24 }, (_, hour) => {
        const value = data[hour] ?? 0;
        const heightPct = max > 0 ? (value / max) * 100 : 0;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 固定 24 小时槽位,索引即稳定键
          <div className="ga-bar-col" key={hour}>
            <div className="ga-bar-value-label">
              {value > 0 ? (
                <span className="weq-number weq-number-inherit">{formatNumber(value)}</span>
              ) : (
                ''
              )}
            </div>
            <div className="ga-bar-track">
              <div
                className="ga-bar-fill"
                style={{
                  height: `${Math.max(heightPct, value > 0 ? 2 : 0)}%`,
                  backgroundColor: color,
                }}
              />
            </div>
            <div className="ga-bar-hour-label">
              <span className="weq-number weq-number-inherit">{hour}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* GitHub-style contribution heatmap (绿墙)                            */
/* ------------------------------------------------------------------ */

const MONTH_NAMES = [
  '1 月',
  '2 月',
  '3 月',
  '4 月',
  '5 月',
  '6 月',
  '7 月',
  '8 月',
  '9 月',
  '10 月',
  '11 月',
  '12 月',
];
const DAY_MS = 86400000;
/** The heatmap always renders a full trailing year (53 weeks ≈ 371 days). */
const HEATMAP_DAYS = 371;

function parseYmd(s: string): Date {
  return timeFormat.timeDate(s) ?? new Date(NaN);
}
function fmtYmd(d: Date): string {
  return timeFormat.formatDate(d);
}

function intensityLevel(count: number, max: number): number {
  if (count <= 0) return 0;
  const r = count / max;
  if (r > 0.66) return 4;
  if (r > 0.33) return 3;
  if (r > 0.12) return 2;
  return 1;
}

export function ContributionHeatmap({ data }: { data: DailyActivityItem[] }) {
  const model = useMemo(() => {
    if (!data || data.length === 0) return null;
    const counts = new Map(data.map((d) => [d.date, d.count]));
    const last = parseYmd(data[data.length - 1].date);

    // Always show a full trailing year ending at the latest active day; older
    // groups are trimmed to the last year, shorter ones are padded back to one.
    const start = new Date(last.getTime() - (HEATMAP_DAYS - 1) * DAY_MS);
    // Align grid start to the Sunday on/just before `start`.
    const gridStart = new Date(start.getTime() - timeFormat.calendarParts(start)!.weekday * DAY_MS);

    const weeks: Array<Array<{ date: string; count: number; inRange: boolean }>> = [];
    const monthLabels: string[] = [];
    let max = 1;
    let total = 0;
    let activeDays = 0;

    const cur = new Date(gridStart);
    let lastMonth = -1;
    while (cur.getTime() <= last.getTime()) {
      const week: Array<{ date: string; count: number; inRange: boolean }> = [];
      let labelForWeek = '';
      for (let i = 0; i < 7; i++) {
        const key = fmtYmd(cur);
        const inRange = cur.getTime() >= start.getTime() && cur.getTime() <= last.getTime();
        const count = inRange ? (counts.get(key) ?? 0) : 0;
        if (inRange) {
          if (count > max) max = count;
          if (count > 0) {
            total += count;
            activeDays += 1;
          }
          if (
            timeFormat.calendarParts(cur)!.day <= 7 &&
            timeFormat.calendarParts(cur)!.month - 1 !== lastMonth &&
            !labelForWeek
          ) {
            labelForWeek = MONTH_NAMES[timeFormat.calendarParts(cur)!.month - 1];
            lastMonth = timeFormat.calendarParts(cur)!.month - 1;
          }
        }
        week.push({ date: key, count, inRange });
        cur.setTime(cur.getTime() + DAY_MS);
      }
      weeks.push(week);
      monthLabels.push(labelForWeek);
    }

    return { weeks, monthLabels, max, total, activeDays };
  }, [data]);

  if (!model) return <EmptyState compact icon={<CalendarDays />} title="暂无活跃数据" />;

  return (
    <div className="ga-heatmap">
      <div className="ga-hm-meta">
        <span>
          共{' '}
          <strong>
            <span className="weq-number weq-number-inherit">{formatNumber(model.total)}</span>
          </strong>{' '}
          条消息 · 活跃{' '}
          <strong>
            <span className="weq-number weq-number-inherit">{model.activeDays}</span>
          </strong>{' '}
          天
        </span>
      </div>
      <div className="ga-hm-scroll">
        <div className="ga-hm-inner">
          <div className="ga-hm-months">
            {model.monthLabels.map((label, i) => (
              <span className="ga-hm-month" key={model.weeks[i]?.[0]?.date ?? label}>
                {label}
              </span>
            ))}
          </div>
          <div className="ga-hm-grid">
            {model.weeks.map((week) => (
              <div className="ga-hm-week" key={week[0]?.date}>
                {week.map((cell) => (
                  <div
                    key={cell.date}
                    className={cn('ga-hm-cell', !cell.inRange && 'is-empty')}
                    data-level={cell.inRange ? intensityLevel(cell.count, model.max) : undefined}
                    title={cell.inRange ? `${cell.date} · ${cell.count} 条` : undefined}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="ga-hm-legend">
        <span>少</span>
        <i data-level={0} />
        <i data-level={1} />
        <i data-level={2} />
        <i data-level={3} />
        <i data-level={4} />
        <span>多</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Word cloud (canvas-measured spiral layout, Chinese-friendly)        */
/* ------------------------------------------------------------------ */

const WC_COLORS = [
  'var(--weq-accent-effective)',
  'color-mix(in srgb, var(--weq-accent-effective) 72%, #8b5cf6)',
  'color-mix(in srgb, var(--weq-accent-effective) 60%, #ec4899)',
  'color-mix(in srgb, var(--weq-accent-effective) 65%, #22c55e)',
  'color-mix(in srgb, var(--weq-accent-effective) 70%, #f59e0b)',
  'color-mix(in srgb, var(--weq-fg-primary) 62%, transparent)',
];

interface PlacedWord {
  word: string;
  count: number;
  x: number;
  y: number;
  fontSize: number;
  color: string;
  weight: number;
}

function rectsOverlap(a: { x: number; y: number; w: number; h: number }, b: typeof a): boolean {
  const pad = 3;
  return !(
    a.x + a.w + pad < b.x ||
    b.x + b.w + pad < a.x ||
    a.y + a.h + pad < b.y ||
    b.y + b.h + pad < a.y
  );
}

function layoutWords(
  words: WordCloudItem[],
  width: number,
  height: number,
  fontFamily: string,
): PlacedWord[] {
  if (width <= 0 || words.length === 0) return [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  const list = words.slice(0, 80);
  const maxCount = list[0].count || 1;
  const minCount = list[list.length - 1].count || 1;
  const minFs = 12;
  const maxFs = Math.min(68, Math.max(36, Math.floor(width / 7)));

  const placed: PlacedWord[] = [];
  const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
  // 均匀网格做空间索引：碰撞检测只比对候选矩形覆盖格子里的已放置矩形（rectsOverlap 带
  // 3px 外扩，登记与查询都按此外扩范围覆盖格子，判定结果与全量扫描一致），放置顺序与
  // 视觉结果不变，但整体复杂度从 O(n²) 降到接近 O(n)。
  const CELL = 32;
  const PAD = 3;
  const grid = new Map<string, number[]>();
  const stamps: number[] = [];
  let query = 0;
  const cellRange = (rect: { x: number; y: number; w: number; h: number }) => ({
    x0: Math.floor((rect.x - PAD) / CELL),
    x1: Math.floor((rect.x + rect.w + PAD) / CELL),
    y0: Math.floor((rect.y - PAD) / CELL),
    y1: Math.floor((rect.y + rect.h + PAD) / CELL),
  });
  const collides = (rect: { x: number; y: number; w: number; h: number }): boolean => {
    query += 1;
    const { x0, x1, y0, y1 } = cellRange(rect);
    for (let gx = x0; gx <= x1; gx += 1) {
      for (let gy = y0; gy <= y1; gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const index of bucket) {
          if (stamps[index] === query) continue;
          stamps[index] = query;
          if (rectsOverlap(rects[index], rect)) return true;
        }
      }
    }
    return false;
  };
  const insert = (rect: { x: number; y: number; w: number; h: number }) => {
    const index = rects.length;
    rects.push(rect);
    const { x0, x1, y0, y1 } = cellRange(rect);
    for (let gx = x0; gx <= x1; gx += 1) {
      for (let gy = y0; gy <= y1; gy += 1) {
        const key = `${gx},${gy}`;
        const bucket = grid.get(key);
        if (bucket) bucket.push(index);
        else grid.set(key, [index]);
      }
    }
  };
  const cx = width / 2;
  const cy = height / 2;

  list.forEach((item, idx) => {
    const t = maxCount === minCount ? 1 : (item.count - minCount) / (maxCount - minCount);
    // 用 >1 的幂曲线拉开高低频差距，凸显重点词（而非线性的"科学计数"）。
    const fontSize = Math.round(minFs + t ** 1.6 * (maxFs - minFs));
    const weight = fontSize > 34 ? 800 : fontSize > 24 ? 700 : fontSize > 17 ? 600 : 500;
    ctx.font = `${weight} ${fontSize}px ${fontFamily}`;
    const w = ctx.measureText(item.word).width;
    const h = fontSize * 1.28;

    let found: { x: number; y: number; w: number; h: number } | null = null;
    for (let tt = 0; tt < 480; tt += 0.32) {
      const r = 3.6 * tt;
      const px = cx + r * Math.cos(tt) - w / 2;
      const py = cy + r * Math.sin(tt) * 0.62 - h / 2;
      if (px < 2 || py < 2 || px + w > width - 2 || py + h > height - 2) continue;
      const rect = { x: px, y: py, w, h };
      if (!collides(rect)) {
        found = rect;
        break;
      }
    }
    if (found) {
      insert(found);
      placed.push({
        word: item.word,
        count: item.count,
        x: found.x,
        y: found.y,
        fontSize,
        color: WC_COLORS[idx % WC_COLORS.length],
        weight,
      });
    }
  });
  return placed;
}

export function WordCloud({ words, height = 300 }: { words: WordCloudItem[]; height?: number }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // 宽度按 16px 分桶：窗口拖拽的逐像素变化不再反复触发整份螺旋布局。
  const [metrics, setMetrics] = useState({ width: 0, fontFamily: 'sans-serif' });

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () =>
      setMetrics((previous) => {
        const width = Math.round(el.clientWidth / 16) * 16;
        const fontFamily = getComputedStyle(el).fontFamily || 'sans-serif';
        return previous.width === width && previous.fontFamily === fontFamily
          ? previous
          : { width, fontFamily };
      });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 布局结果按 words + 分桶宽度 + 字体缓存，无关重渲染不再重算。
  const placed = useMemo(
    () => layoutWords(words, metrics.width, height, metrics.fontFamily),
    [words, metrics, height],
  );

  return (
    <div className="ga-wordcloud" ref={containerRef} style={{ height }}>
      {placed.length === 0 && words.length > 0 ? (
        <div className="ga-loading">
          <Loader2 size={24} className="weq-spin" />
        </div>
      ) : null}
      {placed.map((p) => (
        <span
          key={`${p.word}-${p.x}-${p.y}`}
          className="ga-wc-word"
          style={{
            left: p.x,
            top: p.y,
            fontSize: p.fontSize,
            color: p.color,
            fontWeight: p.weight,
          }}
          title={`${p.word} · ${p.count} 次`}
        >
          {p.word}
        </span>
      ))}
    </div>
  );
}
