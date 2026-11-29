import { FormSelect } from './FormSelect';
import { NumericText } from './NumericText';
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { beijingDay, messageDensity, type MessageDay } from '../lib/messageCalendar';
import '../styles/message-calendar.css';

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const noDays: readonly MessageDay[] = [];
const compactCount = Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

export const MessageCalendar = memo(function MessageCalendar({
  days: suppliedDays,
  start = '',
  end = '',
  onPick,
  allowEmpty = false,
  loading = false,
  busy = false,
  error,
  leading,
  trailing,
  month: controlledMonth,
  onMonthChange,
  dayStatus,
  yearOptions,
  statusText,
  minDay,
  maxDay,
  dateOnly = false,
  fixedWeekCount = true,
  dayProps,
}: {
  days?: readonly MessageDay[];
  start?: string;
  end?: string;
  onPick: (day: string) => void;
  allowEmpty?: boolean;
  loading?: boolean;
  busy?: boolean;
  error?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  month?: string;
  onMonthChange?: (month: string) => void;
  dayStatus?: Record<string, { complete: boolean; reason?: string; paused?: boolean }>;
  yearOptions?: string[];
  statusText?: string;
  minDay?: string;
  maxDay?: string;
  dateOnly?: boolean;
  fixedWeekCount?: boolean;
  dayProps?: (day: string) => HTMLAttributes<HTMLButtonElement>;
}) {
  const days = suppliedDays ?? noDays;
  const [localMonth, setLocalMonth] = useState((start || beijingDay()).slice(0, 7));
  const month = controlledMonth ?? localMonth;
  const gridRef = useRef<HTMLDivElement>(null);
  const outgoingRef = useRef<HTMLDivElement>(null);
  const requestedTurn = useRef<{
    month: string;
    direction: -1 | 1;
    outgoing: HTMLDivElement;
  } | null>(null);
  const setMonth = (value: string, direction?: -1 | 1) => {
    requestedTurn.current = null;
    const grid = gridRef.current;
    const motion = grid?.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
    if (direction && grid?.animate && motion && !motion.matches) {
      // 保存旧日期区的画面。真实日期按钮随月份立刻切换，离场副本不参与交互。
      const outgoing = grid.cloneNode(true) as HTMLDivElement;
      for (const element of outgoing.querySelectorAll('[id]')) element.removeAttribute('id');
      requestedTurn.current = { month: value, direction, outgoing };
    }
    setLocalMonth(value);
    onMonthChange?.(value);
  };
  useLayoutEffect(() => {
    const turn = requestedTurn.current;
    requestedTurn.current = null;
    const grid = gridRef.current;
    const exitLayer = outgoingRef.current;
    if (turn?.month !== month || !grid?.animate || !exitLayer) return;
    const motion = grid.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
    if (!motion || motion.matches) return;

    const offset = turn.direction * 24;
    const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const exitDuration = 85;
    grid.dataset.waitingForMonth = '';
    exitLayer.append(turn.outgoing);
    const exit = turn.outgoing.animate(
      [
        { transform: 'translateX(0)', opacity: 1 },
        { transform: `translateX(${-offset}px)`, opacity: 0 },
      ],
      { duration: exitDuration, easing, fill: 'forwards' },
    );
    const releasePointer = () => {
      if (turn.outgoing.parentElement === exitLayer) delete grid.dataset.waitingForMonth;
    };
    void exit.finished.then(releasePointer, () => {});
    const enter = grid.animate(
      [
        { transform: `translateX(${offset}px)`, opacity: 0 },
        { transform: 'translateX(0)', opacity: 1 },
      ],
      { duration: 140, delay: exitDuration, easing, fill: 'backwards' },
    );
    const release = () => {
      releasePointer();
      motion.removeEventListener('change', cancelWhenReduced);
      turn.outgoing.remove();
    };
    const cancelWhenReduced = () => {
      if (!motion.matches) return;
      enter.cancel();
      exit.cancel();
      release();
    };
    motion.addEventListener('change', cancelWhenReduced);
    void enter.finished.then(release, release);
    return () => {
      release();
      enter.cancel();
      exit.cancel();
    };
  }, [month]);
  const initialized = useRef(false);
  useEffect(() => {
    if (initialized.current || loading) return;
    if (!controlledMonth && !start && days.length) setLocalMonth(days.at(-1)!.day.slice(0, 7));
    initialized.current = true;
  }, [days, loading, start, controlledMonth]);
  const counts = useMemo(() => new Map(days.map((row) => [row.day, row.count])), [days]);
  const maxCount = useMemo(
    () =>
      days.reduce(
        (max, row) =>
          row.day.startsWith(month) &&
          (!minDay || row.day >= minDay) &&
          (!maxDay || row.day <= maxDay)
            ? Math.max(max, row.count)
            : max,
        0,
      ),
    [days, month, minDay, maxDay],
  );
  const [year = 2026, mon = 1] = month.split('-').map(Number);
  const leadingDays = new Date(Date.UTC(year, mon - 1, 1)).getUTCDay();
  const length = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const cellCount = fixedWeekCount ? 42 : Math.ceil((leadingDays + length) / 7) * 7;
  const years = [
    ...new Set([...(yearOptions ?? []), ...days.map((day) => day.day.slice(0, 4)), String(year)]),
  ].sort();
  function move(delta: -1 | 1) {
    initialized.current = true;
    setMonth(new Date(Date.UTC(year, mon - 1 + delta, 1)).toISOString().slice(0, 7), delta);
  }
  return (
    <div className="weq-density-calendar">
      <div className="weq-density-calendar-tools">
        {leading}
        <button type="button" title="上个月" aria-label="上个月" onClick={() => move(-1)}>
          <ChevronLeft size={16} />
        </button>
        <FormSelect
          aria-label="年份"
          value={year}
          onChange={(e) => {
            initialized.current = true;
            setMonth(e.target.value + month.slice(4));
          }}
        >
          {years.map((y) => (
            <option key={y}>{y}</option>
          ))}
        </FormSelect>
        <FormSelect
          aria-label="月份"
          value={mon}
          onChange={(e) => {
            initialized.current = true;
            setMonth(`${year}-${e.target.value.padStart(2, '0')}`);
          }}
        >
          {Array.from({ length: 12 }, (_, i) => i + 1).map((monthNumber) => (
            <option key={monthNumber} value={monthNumber}>
              {monthNumber} 月
            </option>
          ))}
        </FormSelect>
        <button type="button" title="下个月" aria-label="下个月" onClick={() => move(1)}>
          <ChevronRight size={16} />
        </button>
        {trailing}
      </div>
      <div className="weq-density-calendar-weekdays">
        {WEEKDAYS.map((day) => (
          <span key={day} className="weq-density-weekday">
            {day}
          </span>
        ))}
      </div>
      <div className="weq-density-calendar-stage">
        <div className="weq-density-calendar-exit" ref={outgoingRef} aria-hidden="true" inert />
        <div className="weq-density-calendar-grid" ref={gridRef} aria-busy={loading}>
          {Array.from({ length: cellCount }, (_, index) => {
            const date = index - leadingDays + 1;
            const key = `${month}-${index}`;
            if (date < 1 || date > length) return <span key={key} />;
            const day = `${month}-${String(date).padStart(2, '0')}`;
            const future = Boolean(maxDay && day > maxDay);
            const beforeStart = Boolean(minDay && day < minDay);
            const outside = future || beforeStart;
            const unavailable = beforeStart || (dateOnly && future);
            const reason = dayStatus?.[day]?.reason;
            const paused = dayStatus?.[day]?.paused;
            const count = counts.get(day) ?? 0;
            const pending = dayStatus ? !dayStatus[day]?.complete : loading && !counts.has(day);
            const selected = day === start || day === end;
            const inRange = Boolean(start && end && day >= start && day <= end);
            const countText =
              outside || reason
                ? ''
                : pending
                  ? count > 0
                    ? `${compactCount.format(count)}+`
                    : paused
                      ? '暂停'
                      : '…'
                  : count || suppliedDays || dayStatus
                    ? compactCount.format(count)
                    : '';
            return (
              <button
                {...dayProps?.(day)}
                type="button"
                key={key}
                data-density={messageDensity(count, maxCount)}
                className={`${selected && !outside ? 'is-selected' : ''} ${inRange && !outside ? 'is-range' : ''} ${outside ? 'is-future' : ''}`}
                aria-pressed={(selected || inRange) && !outside}
                aria-label={
                  unavailable
                    ? `${day}，不在可选范围内`
                    : dateOnly
                      ? day
                      : future
                        ? `${day}，未来日期不统计`
                        : reason
                          ? `${day}，${reason}`
                          : paused
                            ? `${day}，统计已暂停`
                            : pending
                              ? count > 0
                                ? `${day}，已计 ${count} 条，尚未完成`
                                : `${day}，消息数量统计中`
                              : `${day}，${count} 条消息`
                }
                title={
                  unavailable
                    ? `${day}（北京时间）：不在可选范围内`
                    : dateOnly
                      ? `${day}（北京时间）`
                      : future
                        ? `${day}（北京时间）：未来日期不统计`
                        : reason
                          ? `${day}（北京时间）：${reason}`
                          : paused
                            ? `${day}（北京时间）：统计已暂停`
                            : pending
                              ? count > 0
                                ? `${day}（北京时间）：已计 ${count.toLocaleString('zh-CN')} 条，尚未完成`
                                : `${day}（北京时间）：消息数量统计中`
                              : `${day}（北京时间）：${count.toLocaleString('zh-CN')} 条`
                }
                disabled={outside || busy || (!allowEmpty && (loading || !count))}
                onClick={() => {
                  initialized.current = true;
                  onPick(day);
                }}
              >
                <span>
                  <span className="weq-number weq-number-inherit">{date}</span>
                </span>
                {dateOnly ? null : (
                  <small>
                    <NumericText>{countText}</NumericText>
                  </small>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <div className="weq-density-calendar-status" role="status">
        {statusText ?? (
          <NumericText>
            {loading
              ? '正在读取消息数量…'
              : `北京时间 · ${days.filter((day) => day.count > 0).length} 个有记录日期`}
          </NumericText>
        )}
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
});
