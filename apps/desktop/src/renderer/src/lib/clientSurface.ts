import type { SettingsClient } from '../../../shared/feature_access';
import { isAccountGateway } from './accountGateway';
import { isRemoteClient } from './remoteClient';
import { IS_WEB } from './target.shared';

export function clientSurface(remote = isRemoteClient()): SettingsClient {
  if (remote) return 'remote';
  if (!IS_WEB) return 'desktop';
  return isAccountGateway ? 'web' : 'standalone-web';
}
