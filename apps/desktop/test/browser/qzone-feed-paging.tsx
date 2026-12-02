import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { QzoneVirtualRows } from '../../src/renderer/src/views/QzoneVirtualRows';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/qzone.css';

interface Row {
  key: string;
  height: number;
}

const page = (index: number) =>
  Array.from({ length: 10 }, (_, item) => ({
    key: `feed-${index}-${item}`,
    // 行高与列表估算值不同，覆盖测量后的位置修正。
    height: 140 + ((index * 10 + item) % 5) * 45,
  }));

declare global {
  interface Window {
    qzoneFeedPaging: { setLoading(loading: boolean): void; appendPage(): void };
  }
}

function Scene() {
  const [rows, setRows] = useState<Row[]>(() => [page(0), page(1), page(2)].flat());
  const [loading, setLoading] = useState(false);
  window.qzoneFeedPaging = {
    setLoading: (value) => flushSync(() => setLoading(value)),
    appendPage: () =>
      flushSync(() => {
        setRows((current) => [...current, ...page(current.length / 10)]);
        setLoading(false);
      }),
  };
  return (
    <div className="weq-qzn-scroll" style={{ height: 600 }}>
      <div className="weq-qzn-timeline">
        <div className="weq-qzn-section-title">
          <h2>好友动态</h2>
        </div>
        <QzoneVirtualRows
          rows={rows}
          active
          selectionMode={false}
          focusRequest={null}
          renderRow={(row) => (
            <article className="weq-qzn-post" data-feed={row.key} style={{ height: row.height }}>
              {row.key}
            </article>
          )}
        />
        <div className="weq-qzn-page-sentinel">
          {loading ? <p className="weq-qzn-status">正在加载更多…</p> : null}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Scene />);
