import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsDialog } from '../../src/renderer/src/components/SettingsDialog';
import { DatabaseRepairSection } from '../../src/renderer/src/components/settings/DatabaseRepairSection';
import { useThemeStore } from '../../src/renderer/src/state/theme';
import { useViewState } from '../../src/renderer/src/state/view';
import {
  acceptPreferences,
  bindAccountState,
  acceptAccountState,
} from '../../src/renderer/src/lib/clientPreferences';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/mobile-web.css';

useViewState.setState({ openedUin: '10001' });
const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'notification-fixture' };
bindAccountState(binding);
acceptAccountState({ revision: 0, values: {}, records: {} }, binding);
acceptPreferences(
  { revision: 1, values: { messageNotifications: false, applicationBadge: true }, records: {} },
  false,
);
Object.assign(window, { notificationTheme: useThemeStore });
function Fixture() {
  const [section, setSection] = useState<'mail' | 'global'>('mail');
  Object.assign(window, { openNotificationSettings: setSection });
  return (
    <div style={{ height: '100dvh', display: 'flex' }}>
      {new URL(location.href).searchParams.get('surface') === 'damage' ? (
        <div className="weq-set">
          <DatabaseRepairSection onOpen={() => {}} />
        </div>
      ) : (
        <SettingsDialog
          key={section}
          open
          initialSection={section}
          onClose={() => {}}
          onOpenMaintenance={() => {}}
          onOpenRecalls={() => {}}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
