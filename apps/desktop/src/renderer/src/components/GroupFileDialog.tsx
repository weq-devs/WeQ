import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, LocateFixed, RefreshCw, Square, X } from 'lucide-react';
import { client, trpc } from '../trpc/client';
import { useQQAutoRefresh } from '../hooks/useQQAutoRefresh';
import { useExportSavePolicy } from '../hooks/useExportSavePolicy';
import { useMediaSave } from './MediaSaveControls.shared';
import { MediaSaveControls } from './MediaSaveControls';
import { ServerSavePrompt } from './ServerSavePrompt';
import { ProfileDetailSurface } from './ProfileDetailSurface';
import { GroupFileManager } from './GroupFileManager';
import { GroupFileMessageResults } from './GroupFileMessageResults';
import { useQQAction, withQQAccountScope } from './qq-actions/shared.shared';
import { collectGroupFileSubtree, resolveGroupFileSelection } from '../lib/groupFileSelection';
import type { GroupFileWire, GroupFolderWire } from '../lib/groupFile';
import '../styles/group-media.css';
import { useExportReportDialog } from '../views/export/ExportReportControl.shared';
import { GroupResourceNavigation } from './GroupResourceNavigation';
import { z } from 'zod/v3';
import { usePageState } from './PageSnapshots.shared';
import { PageScrollSnapshot } from './PageScrollSnapshot';
import { PAGE_REENTRY_STALE_MS } from '../lib/pageDataCache';
import { useRenderDocument } from '../lib/renderDocument';
import { IS_ELECTRON } from '../lib/target.shared';
import { useToolWindowCloseRequest } from '../hooks/useCompositionWindow';
import { useToast } from './Toast.shared';

export interface Props {
  embedded?: boolean;
  standalone?: boolean;
  groupCode: string;
  groupName: string;
  initialFolderId?: string;
  initialFileId?: string;
  onClose: () => void;
  onJumpToMessage?: (sequence: string, messageId: string) => void;
}
interface Crumb {
  id: string;
  name: string;
  known?: boolean;
}
const ROOT: Crumb = { id: '/', name: '全部文件' };
const folderPathSchema = z
  .array(z.object({ id: z.string(), name: z.string(), known: z.boolean().optional() }))
  .min(1);
function GroupFileDialogBody({
  embedded,
  standalone,
  groupCode,
  groupName,
  initialFolderId,
  initialFileId,
  onClose,
  onJumpToMessage,
}: Props) {
  const a = useQQAction(`group-file-window:${groupCode}`);
  const save = useExportSavePolicy();
  const push = useToast((state) => state.push);
  const report = useExportReportDialog();
  const [transferTarget, setTransferTarget] = useState<{
    directory: string;
    fileId: string;
  } | null>(null);
  const [locatingFile, setLocatingFile] = useState<GroupFileWire | null>(null);
  const [crumbs, setCrumbs] = usePageState<Crumb[]>(
    `group-files:${groupCode}:path`,
    initialFolderId && initialFolderId !== '/'
      ? [ROOT, { id: initialFolderId, name: '定位目录', known: false }]
      : [ROOT],
    folderPathSchema,
    false,
    !initialFolderId && !initialFileId,
  );
  const root = useRef<HTMLElement | null>(null),
    mounted = useRef(true);
  const navigationGuard = useRef<(() => Promise<boolean>) | null>(null);
  const setGuard = useCallback((guard: (() => Promise<boolean>) | null) => {
    navigationGuard.current = guard;
  }, []);
  const renderDocument = useRenderDocument();
  const desktopPopup = IS_ELECTRON && standalone && renderDocument !== document;
  const canLeave = async () => ((await navigationGuard.current?.()) ?? true) && mounted.current;
  useToolWindowCloseRequest(desktopPopup ? renderDocument.defaultView : null, canLeave);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = crumbs.at(-1) ?? ROOT;
  const mediaSave = useMediaSave({ foreground: true, ownerKey: current.id });
  const read = trpc.account.listGroupFiles.useQuery(
    { ...a.binding!, groupCode, folderId: current.id },
    {
      ...useQQAutoRefresh(a.available),
      staleTime: PAGE_REENTRY_STALE_MS,
      refetchOnMount: initialFileId ? 'always' : true,
      refetchOnWindowFocus: true,
    },
  );
  const listing = read.data?.targetDirectory === current.id ? read.data : null;
  const savedFiles = useMemo(
    () =>
      (listing?.files ?? []).map((file) => ({
        fileId: file.fileId,
        fileName: file.fileName,
        fileSize: file.fileSize,
      })),
    [listing?.files],
  );
  const savedLocations = trpc.account.mediaResource.groupFileLocations.useQuery(
    { ...a.binding!, groupCode, files: savedFiles },
    {
      enabled: IS_ELECTRON && Boolean(a.binding) && savedFiles.length > 0,
      staleTime: 0,
      refetchOnMount: true,
      refetchOnWindowFocus: true,
      retry: false,
    },
  );
  const savedByFileId = useMemo(
    () => new Map((savedLocations.data ?? []).map((item) => [item.fileId, item])),
    [savedLocations.data],
  );
  const error = read.error?.message ?? (read.data && !listing ? '返回目录与目标不一致' : null);
  const loading = read.isFetching && !listing;
  const searchMissing =
    !!initialFileId &&
    a.available &&
    read.isFetchedAfterMount &&
    !read.isFetching &&
    !error &&
    !!listing &&
    current.id === (initialFolderId ?? '/') &&
    !listing.files.some((file) => file.fileId === initialFileId);
  const focusFile = transferTarget
    ? transferTarget.directory === current.id
      ? transferTarget.fileId
      : undefined
    : current.id === (initialFolderId ?? '/')
      ? initialFileId
      : undefined;
  const located = useRef('');
  useEffect(() => {
    if (!focusFile) {
      located.current = '';
      return;
    }
    if (!listing) return;
    const key = JSON.stringify([current.id, focusFile, transferTarget]);
    if (located.current === key) return;
    const row = [...(root.current?.querySelectorAll<HTMLElement>('[data-file-id]') ?? [])].find(
      (element) => element.dataset.fileId === focusFile,
    );
    if (row) located.current = key;
    row?.scrollIntoView({ block: 'center' });
  }, [current.id, focusFile, listing, transferTarget]);
  const leave = async (action: () => void) => {
    if (await canLeave()) action();
  };
  const refresh = async () => {
    const result = await read.refetch();
    if (result.error) throw result.error;
  };
  const fileSource = (file: GroupFileWire) => ({
    kind: 'group-file' as const,
    groupCode,
    fileId: file.fileId,
    folderId: current.id,
    fileName: file.fileName,
    busId: file.busId,
  });
  async function openSavedGroupFile(file: GroupFileWire, key: string) {
    if (!a.binding) return;
    try {
      const opened = await client.account.mediaResource.openGroupFile.mutate({
        ...a.binding,
        groupCode,
        fileId: file.fileId,
        fileName: file.fileName,
        fileSize: file.fileSize,
        key,
      });
      if (!opened) void savedLocations.refetch();
    } catch (reason) {
      push({
        tone: 'error',
        title: '媒体保存操作失败',
        detail: reason instanceof Error ? reason.message : String(reason),
      });
      void savedLocations.refetch();
    }
  }
  async function saveSelected(files: GroupFileWire[], folders: GroupFolderWire[]) {
    if (!listing || !a.binding || !save.binding) throw new Error('账号或目录尚未就绪');
    if (files.length === 1 && folders.length === 0) {
      await mediaSave.run(fileSource(files[0]!));
      return;
    }
    const binding = { ...a.binding };
    const isCurrent = () => mounted.current && save.isCurrent();
    const path = crumbs
      .slice(1)
      .filter((crumb) => crumb.known !== false)
      .map((crumb) => crumb.name);
    const selected = await resolveGroupFileSelection({
      keys: new Set([
        ...files.map((file) => `file:${file.fileId}`),
        ...folders.map((folder) => `folder:${folder.folderId}`),
      ]),
      selected: new Map(),
      listing,
      path,
      cache: new Map(),
      load: (folder) =>
        collectGroupFileSubtree(
          { id: folder.folderId, path: [...path, folder.folderName || folder.folderId] },
          (directory) =>
            client.account.listGroupFiles.query({ ...binding, groupCode, folderId: directory }),
          isCurrent,
        ),
    });
    if (!isCurrent()) return;
    if (!selected.size) throw new Error('所选文件夹中没有可保存的文件');
    const name = `${groupName} 群文件`;
    const includeIntegrityReport = await report.choose();
    if (includeIntegrityReport === null || !isCurrent()) return;
    const savePolicy = await save.prepareSave(undefined, { kind: 'bundle', name });
    if (!savePolicy || !isCurrent()) return;
    await client.account.startGroupFileExport.mutate({
      ...binding,
      includeIntegrityReport,
      saveSelection: true,
      groupCode,
      name,
      savePolicy,
      files: [...selected.values()].map((file) => ({
        fileId: file.fileId,
        fileName: file.fileName,
        busId: file.busId,
        path: file.path,
      })),
      concurrency: 4,
    });
  }
  return (
    <ProfileDetailSurface
      embedded={embedded}
      presentation="sidecar"
      title="群文件"
      className="modal-scrim group-album-scrim"
      onClose={() => void leave(onClose)}
    >
      {report.dialog}
      <section
        className="group-album-dialog group-file-dialog"
        ref={root}
        role="region"
        aria-label={`${groupName}的群文件`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {save.serverLocation && (
          <ServerSavePrompt name={save.serverLocation.name} onChoose={save.chooseServerLocation} />
        )}
        <header hidden={embedded && !standalone && !mediaSave.downloading}>
          <div hidden={embedded && !standalone}>
            <strong>群文件</strong>
            <span>{groupName}</span>
          </div>
          {mediaSave.downloading && (
            <button
              className="icon-button"
              type="button"
              title="停止本次下载"
              aria-label="停止当前媒体下载"
              onClick={() => void mediaSave.cancel()}
            >
              <Square size={16} />
            </button>
          )}
          {!(embedded && !standalone) && !desktopPopup ? (
            <button
              className="icon-button"
              type="button"
              title="关闭"
              aria-label="关闭群文件"
              onClick={() => void leave(onClose)}
            >
              <X size={18} />
            </button>
          ) : null}
        </header>
        <PageScrollSnapshot
          className="group-album-body"
          snapshotKey={JSON.stringify(['group-files', groupCode, current.id, initialFileId])}
        >
          {embedded && !standalone && crumbs.length < 2 ? null : (
            <GroupResourceNavigation
              label="群文件目录"
              items={crumbs}
              onBack={() => void leave(() => setCrumbs((old) => old.slice(0, -1)))}
              onSelect={(index) => void leave(() => setCrumbs((old) => old.slice(0, index + 1)))}
            />
          )}
          {!a.available && <p role="status">QQ 在线能力未就绪</p>}
          {searchMissing && <p role="status">搜索命中的文件已删除或当前目录不可见。</p>}
          {error && (
            <div className="weq-file-read-error">
              <p role="alert">{error}</p>
              <button
                type="button"
                className="weq-set-iconbtn"
                title="重试读取目录"
                aria-label="重试读取目录"
                disabled={read.isFetching}
                onClick={() => void read.refetch()}
              >
                <RefreshCw size={16} aria-hidden />
              </button>
            </div>
          )}
          {loading && (
            <div className="group-album-state" role="status">
              <Loader2 size={18} className="weq-spin" />
              <span>正在读取群文件…</span>
            </div>
          )}
          {locatingFile && a.binding && onJumpToMessage && (
            <GroupFileMessageResults
              key={locatingFile.fileId}
              groupCode={groupCode}
              fileId={locatingFile.fileId}
              fileName={locatingFile.fileName}
              binding={a.binding}
              onClose={() => setLocatingFile(null)}
              onJump={(sequence, messageId) =>
                void leave(() => {
                  onClose();
                  onJumpToMessage(sequence, messageId);
                })
              }
            />
          )}
          <GroupFileManager
            groupId={Number(groupCode)}
            directory={current.id}
            files={listing?.files ?? []}
            folders={listing?.folders ?? []}
            loading={!listing && (loading || !!error || !a.available)}
            highlightedFileId={focusFile}
            onLocateFile={(directory, fileId) => {
              setTransferTarget({ directory, fileId });
              if (directory === '/') setCrumbs([ROOT]);
            }}
            onChanged={refresh}
            onNavigationGuard={setGuard}
            onOpenFolder={(folder) =>
              setCrumbs((old) => [
                ...old,
                { id: folder.folderId, name: folder.folderName || folder.folderId },
              ])
            }
            onSaveSelected={saveSelected}
            renderFileAction={(file) => (
              <>
                {onJumpToMessage && (
                  <button
                    type="button"
                    className="weq-set-iconbtn weq-file-locate"
                    title="定位原消息"
                    aria-label={`定位原消息 ${file.fileName}`}
                    disabled={!a.binding}
                    onClick={() => setLocatingFile(file)}
                  >
                    <LocateFixed size={16} />
                  </button>
                )}
                <MediaSaveControls
                  save={mediaSave}
                  source={fileSource(file)}
                  className="icon-button"
                  label={`保存 ${file.fileName}`}
                  iconOnly
                  existingSaved={
                    savedByFileId.has(file.fileId)
                      ? {
                          open: () => openSavedGroupFile(file, savedByFileId.get(file.fileId)!.key),
                        }
                      : undefined
                  }
                />
              </>
            )}
          />
        </PageScrollSnapshot>
      </section>
    </ProfileDetailSurface>
  );
}
const Scoped = withQQAccountScope(GroupFileDialogBody, (props) => ({
  kind: 'group-resource',
  request: {
    kind: 'files',
    groupCode: props.groupCode,
    groupName: props.groupName,
    initialFolderId: props.initialFolderId,
    initialFileId: props.initialFileId,
  },
}));
export function GroupFileDialog(props: Props) {
  return <Scoped key={props.groupCode} {...props} />;
}
