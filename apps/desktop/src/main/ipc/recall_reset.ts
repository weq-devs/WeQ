import { basename } from 'node:path';
import { getAppContext, visitOpenAccounts } from '../context/app_context';
import { currentAccountRuntime } from '../context/account_runtime';
import type { RecallResetOffer } from '../../shared/settings_reset';

export async function inspectRecallReset(allOpen = false) {
  const pending = new Map<
    string,
    Promise<{
      offer: RecallResetOffer;
      remove?: () => Promise<boolean>;
    } | null>
  >();
  const inspect = (ctx: ReturnType<typeof getAppContext>) => {
    const services = ctx.services;
    const record = services?.accountConfig.getRecord();
    const dbPath = ctx.account?.msgDbPath;
    if (!services || !record || !dbPath || pending.has(dbPath)) return;
    const { uin, configId, dataDir } = record;
    const label = ctx.accountIsStatic
      ? `${uin} · ${basename(dataDir ?? '') || '离线备份'}`
      : `${uin} · 本机 QQ`;
    const service = services.antiRecall;
    const runtime = currentAccountRuntime();
    pending.set(
      dbPath,
      (async () => {
        const state = await service.previewResetTriggerRemoval().catch(() => null);
        if (!state || ctx.services !== services) return null;
        return {
          offer: { source: configId, label, confirmation: state.confirmation },
          remove: state.confirmation
            ? runtime.bind(service.prepareResetTriggerRemoval(state.confirmation))
            : undefined,
        };
      })(),
    );
  };
  inspect(getAppContext());
  if (allOpen) visitOpenAccounts(inspect);
  return (await Promise.all(pending.values())).filter((item) => item !== null);
}
