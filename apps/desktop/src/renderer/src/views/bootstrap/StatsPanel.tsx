/**
 * 按需挂载的环境诊断与存储统计：
 *
 *   - hero card: QQ logo + version + data-dir path (or pick button)
 *   - 本机登录记录：上次 QQ 登录时间、A1 Key、设备 GUID
 *   - three stat cards: 本地账号 / 目录大小 / 在线实例
 *   - "数据库占用" card: GitHub-style language bar over the 8 largest databases
 *
 * The chart re-fetches on account switch and replays its entry animation.
 * (ColumnChart/ColumnSkeleton are kept for reuse but no longer rendered here.)
 */

import { formatBytes } from '../../lib/format';
import { NumericText } from '../../components/NumericText';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { FolderOpen, Layers } from 'lucide-react';
import { formatUnixTime } from '@weq/time';
import { client, trpc } from '../../trpc/client';
import type { DirSizeProgress, GlobalInstallInfo } from '@weq/service';
import logoUrl from '@resources/img/QQ.png';

/** 图例与条形共用主题色阶，混入前景色使浅主题色在浅背景上仍可分辨。 */
const SHADE_WEIGHTS = [55, 20, 45, 10, 50, 25, 40, 15];

function shade(i: number): string {
  return `color-mix(in srgb, var(--weq-accent-effective) ${SHADE_WEIGHTS[i % SHADE_WEIGHTS.length] ?? 55}%, var(--weq-fg-primary))`;
}

/** Vertical gradient (bright top → base bottom) for an animated column. */
function gradient(i: number): string {
  const base = shade(i);
  const hi = `color-mix(in srgb, ${base} 75%, var(--weq-bg-surface))`;
  return `linear-gradient(180deg, ${hi} 0%, ${base} 100%)`;
}

export function StatsPanel({
  install,
  selectedUin,
  loginAccount,
  counts,
  onPickRoot,
  disabled,
}: {
  install: GlobalInstallInfo;
  selectedUin: string | null;
  loginAccount?: { lastLoginAt: number; hasA1Key: boolean; hasGuid: boolean };
  counts: { userData: number | null; online: number | null };
  onPickRoot: () => void;
  disabled?: boolean;
}): ReactElement {
  const dbSizes = trpc.bootstrap.dbFileSizes.useQuery(
    { uin: selectedUin ?? '' },
    { enabled: !!selectedUin, refetchOnWindowFocus: false },
  );

  return (
    <div className="weq-stats">
      {/* Hero: QQ identity + version + data dir */}
      <section className="weq-stats-head">
        <img src={logoUrl} alt="" className="weq-stats-logo" width={56} height={56} />
        <div className="weq-stats-head-info">
          <span className="weq-stats-title-label">QQ 版本</span>
          <span className="weq-stats-version">
            <NumericText>{install.version ?? '未知'}</NumericText>
          </span>
          {install.hasUserData ? (
            // The path itself is the control: click it anytime to re-pick the
            // QQ data directory (e.g. after moving QQ data to another disk).
            <button
              type="button"
              className="weq-stats-path weq-stats-path-btn"
              onClick={onPickRoot}
              disabled={disabled}
              title={`${install.userDataPath ?? ''}\n点击更改 QQ 数据目录`}
            >
              <FolderOpen size={12} strokeWidth={1.9} aria-hidden />
              <span className="weq-stats-path-txt">{install.userDataPath ?? '—'}</span>
            </button>
          ) : (
            <button
              className="weq-action-soft weq-stats-pick"
              onClick={onPickRoot}
              disabled={disabled}
            >
              <FolderOpen size={14} strokeWidth={1.8} aria-hidden />
              选择数据目录
            </button>
          )}
        </div>
      </section>

      {loginAccount && (
        <dl className="weq-stats-login">
          <dt>上次 QQ 登录</dt>
          <dd>
            {loginAccount.lastLoginAt === 0 ? (
              '无登录记录'
            ) : (
              <NumericText>{formatUnixTime(loginAccount.lastLoginAt) || '未知'}</NumericText>
            )}
          </dd>
          <dt>A1 Key</dt>
          <dd>{loginAccount.hasA1Key ? '已缓存' : '未缓存'}</dd>
          <dt>设备 GUID</dt>
          <dd>{loginAccount.hasGuid ? '已检测到' : '未检测到'}</dd>
        </dl>
      )}

      {/* Stat cards */}
      <section className="weq-bignums">
        <BigNumber value={counts.userData ?? '—'} label="本地账号" />
        <DirSizeCard uin={selectedUin} />
        <BigNumber value={counts.online ?? '—'} label="在线实例" accent />
      </section>

      {/* Language-style database bar */}
      <section className="weq-chart">
        <ChartTitle icon={<Layers size={15} strokeWidth={1.8} aria-hidden />} title="数据库占用" />
        {!selectedUin ? (
          <ChartEmpty>选择账号后显示</ChartEmpty>
        ) : dbSizes.isLoading ? (
          <BarSkeleton />
        ) : (dbSizes.data?.length ?? 0) === 0 ? (
          <ChartEmpty>未发现数据库文件</ChartEmpty>
        ) : (
          <LanguageBar key={`db-${selectedUin}`} items={dbSizes.data ?? []} />
        )}
      </section>
    </div>
  );
}

/**
 * Animate `display` toward `target` with a short ease-out so the directory
 * size count visibly glides upward while the scan streams progress.
 */
function useAnimatedNumber(target: number, durationMs = 320): number {
  const [display, setDisplay] = useState(target);
  const currentRef = useRef(target);

  useEffect(() => {
    const from = currentRef.current;
    if (from === target) {
      setDisplay(target);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const tick = (now: number): void => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - (1 - t) ** 3;
      const next = from + (target - from) * eased;
      currentRef.current = next;
      setDisplay(next);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);

  return display;
}

/**
 * Directory-size stat: subscribes to the live scan so a huge QQ data dir
 * animates the number upward instead of sitting on a static ellipsis while
 * it counts.
 */
function DirSizeCard({ uin }: { uin: string | null }): ReactElement {
  const [progress, setProgress] = useState<DirSizeProgress | null>(null);
  const [failed, setFailed] = useState(false);
  const bytes = useAnimatedNumber(progress?.bytes ?? 0);

  useEffect(() => {
    setFailed(false);
    if (!uin) {
      setProgress(null);
      return;
    }
    setProgress(null);
    const sub = client.bootstrap.accountDirSizeProgress.subscribe(
      { uin },
      {
        onData: setProgress,
        onError: (err) => {
          console.error('[stats] account dir size progress error', err);
          setFailed(true);
        },
      },
    );
    return () => sub.unsubscribe();
  }, [uin]);

  const scanning = uin !== null && !failed && (progress === null || !progress.done);
  const value = uin === null || failed ? '—' : progress === null ? '…' : formatBytes(bytes);

  return (
    <BigNumber
      value={value}
      label={failed ? '目录大小（读取失败）' : '目录大小'}
      scanning={scanning}
    />
  );
}

function BigNumber({
  value,
  label,
  accent,
  scanning,
}: {
  value: number | string;
  label: string;
  accent?: boolean;
  scanning?: boolean;
}): ReactElement {
  return (
    <div className="weq-bignum">
      <div className={`weq-bignum-v weq-number ${accent ? 'is-accent' : ''}`}>{value}</div>
      <div className="weq-bignum-l">
        {label}
        {scanning ? <span className="weq-bignum-scan" aria-hidden /> : null}
      </div>
    </div>
  );
}

function ChartTitle({ icon, title }: { icon: ReactElement; title: string }): ReactElement {
  return (
    <div className="weq-chart-title">
      <span className="weq-line-icon">{icon}</span>
      {title}
    </div>
  );
}

function ChartEmpty({ children }: { children: React.ReactNode }): ReactElement {
  return <div className="weq-chart-empty">{children}</div>;
}

function LanguageBar({ items }: { items: Array<{ name: string; bytes: number }> }): ReactElement {
  const total = items.reduce((s, i) => s + i.bytes, 0) || 1;
  return (
    <div className="weq-langbar-wrap">
      <div className="weq-langbar weq-anim-wipe">
        {items.map((it, i) => (
          <span
            key={it.name}
            className="weq-langbar-seg"
            style={{ width: `${(it.bytes / total) * 100}%`, background: shade(i) }}
            title={`${it.name} · ${formatBytes(it.bytes)}`}
          />
        ))}
      </div>
      <ul className="weq-legend">
        {items.map((it, i) => (
          <li key={it.name} className="weq-legend-item">
            <span className="weq-legend-dot" style={{ background: shade(i) }} />
            <span className="weq-legend-name" title={it.name}>
              {it.name}
            </span>
            <span className="weq-legend-size weq-number">{formatBytes(it.bytes)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function _ColumnChart({ items }: { items: Array<{ name: string; bytes: number }> }): ReactElement {
  const top = items.slice(0, 8);
  const max = top.reduce((m, i) => Math.max(m, i.bytes), 0) || 1;
  return (
    <div className="weq-cols">
      {top.map((it, i) => (
        <div key={it.name} className="weq-col" title={`${it.name} · ${formatBytes(it.bytes)}`}>
          <span className="weq-col-size weq-number">{formatBytes(it.bytes)}</span>
          <span className="weq-col-track">
            <span
              className="weq-col-fill weq-anim-rise"
              style={{
                height: `${Math.max((it.bytes / max) * 100, 2)}%`,
                background: gradient(i),
                animationDelay: `${i * 55}ms`,
              }}
            />
          </span>
          <span className="weq-col-name" title={it.name}>
            {it.name}
          </span>
        </div>
      ))}
    </div>
  );
}

function BarSkeleton(): ReactElement {
  return (
    <div className="weq-langbar-wrap">
      <div className="weq-langbar weq-skel" />
      <ul className="weq-legend">
        {['one', 'two', 'three', 'four'].map((key) => (
          <li key={key} className="weq-legend-item">
            <span className="weq-legend-dot weq-skel" />
            <span className="weq-skel-line" style={{ width: '5rem' }} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function _ColumnSkeleton(): ReactElement {
  const heights = [70, 52, 88, 40, 64, 30, 76, 46];
  return (
    <div className="weq-cols">
      {heights.map((h) => (
        <div key={h} className="weq-col">
          <span className="weq-col-track">
            <span className="weq-col-fill weq-skel" style={{ height: `${h}%` }} />
          </span>
          <span className="weq-skel-line" style={{ width: '70%' }} />
        </div>
      ))}
    </div>
  );
}
