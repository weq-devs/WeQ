import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { ChannelView } from '../../src/renderer/src/views/ChannelView';
import '../../src/renderer/src/styles/index.css';

const theme = new URLSearchParams(location.search).get('theme');
if (theme === 'dark') document.documentElement.dataset.theme = 'dark';

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <div style={{ height: '100vh' }}>
      <ChannelView
        binding={{ expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' }}
        nickname="测试账号"
        online
        onOpenDirect={() => undefined}
      />
    </div>
  </QueryClientProvider>,
);
