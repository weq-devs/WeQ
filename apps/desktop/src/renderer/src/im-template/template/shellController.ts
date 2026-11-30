// @ts-nocheck
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SIDEBAR_WIDTH, loadLayoutNumber, saveLayoutNumber } from './layoutStorage';
import { usePageSnapshotKey, usePageState } from '../../components/PageSnapshots.shared';
import { pageSnapshots, pageValue } from '../../lib/pageSnapshots';
import { isSingleColumnLayout } from '../../lib/responsiveLayout';
import {
  isMobileNavigation,
  mobileBack,
  pushMobileBack,
  resetMobileRoot,
} from '../../hooks/useMobileNavigation';
import { z } from 'zod/v3';
import { contactWorkspaceTabSchema, type ContactWorkspaceTab } from '../../lib/profileNavigation';
import type { Contact, ContactNoticeView, ContactTab, Conversation, MainView } from './types';

type GroupConversation = Extract<Conversation, { type: 'group' }>;

export type ShellNavigation = 'open' | 'detail';

type ShellSelectionState = {
  activeConversationId: string | null;
  contactNotice: ContactNoticeView | null;
  contactOverviewOpen: boolean;
  selectedContactId: string | null;
  selectedGroupConversationId: string | null;
  view: MainView;
};

export type ChatShellHistoryAdapter = {
  isMobileShell: () => boolean;
  shouldAutoSelectConversation: () => boolean;
  replaceShell: () => void;
  pushShellDetail: () => void;
  pushConversationDetail: (conversationId: string) => void;
};

export const noopChatShellHistoryAdapter: ChatShellHistoryAdapter = {
  isMobileShell: () => false,
  shouldAutoSelectConversation: () => true,
  replaceShell: () => undefined,
  pushShellDetail: () => undefined,
  pushConversationDetail: () => undefined,
};

export type UseChatShellControllerOptions = {
  conversations: Conversation[];
  contacts: Contact[];
  initialActiveConversationId: string | null;
  initialView?: MainView;
  startupView?: 'home' | 'messages' | null;
  sidebarWidthStorageKey: string;
  history: ChatShellHistoryAdapter;
  captureMobileReturn?: () => () => void;
  onReadConversation?: (conversationId: string) => void;
  onOpenContactNotice?: (kind: ContactNoticeView) => void;
};

export function useChatShellController({
  conversations,
  contacts,
  initialActiveConversationId,
  initialView = 'messages',
  startupView = null,
  sidebarWidthStorageKey,
  history: historyAdapter,
  captureMobileReturn,
  onReadConversation,
  onOpenContactNotice,
}: UseChatShellControllerOptions) {
  /**
   * 启动栏目直接作为 `shell:view` 的初始值：首帧就落在指定栏目，不先渲染一次
   * `initialView` 再用 effect 纠正（那会闪一下消息页，也让首帧现场是错的）。
   * 之后 `startupView` 变化不再应用 —— 用户已经切走的页面不能被启动页抢回来。
   */
  const [view, setView] = usePageState<MainView>(
    'shell:view',
    startupView ?? initialView,
    z.enum([
      'home',
      'messages',
      'contacts',
      'more',
      'collections',
      'guild-direct',
      'export',
      'agentlab',
      'cache',
      'tools',
      'qzone',
      'mail',
      'channel',
      'annual',
    ]),
  );
  const viewSnapshotKey = usePageSnapshotKey('shell:view');
  const startupRecorded = useRef(false);
  useLayoutEffect(() => {
    if (!startupView || startupRecorded.current || !viewSnapshotKey) return;
    startupRecorded.current = true;
    // 首帧已经落在 startupView；再把它登记成"当前现场"，崩溃后冷启动才回得到这一栏。
    // 只写存储、不动 React 状态 —— 不能靠 effect 事后切页，那会让首帧是错的。
    try {
      pageSnapshots.write(viewSnapshotKey, startupView);
    } catch {
      /* 现场写不进去不影响本次启动 */
    }
  }, [startupView, viewSnapshotKey]);
  const [query, setQuery] = usePageState('shell:query', '', pageValue.string);
  const [contactTab, setContactTab] = usePageState<ContactTab>(
    'shell:contact-tab',
    'friends',
    z.enum(['friends', 'groups']),
  );
  const [contactDetailTab, setContactDetailTab] = usePageState<ContactTab | null>(
    'shell:contact-detail-tab',
    null,
    z.enum(['friends', 'groups']).nullable(),
  );
  const activeContactDetailTab = contactDetailTab ?? contactTab;
  const [contactNotice, setContactNotice] = usePageState<ContactNoticeView | null>(
    'shell:notice',
    null,
    z.enum(['friend', 'group']).nullable(),
  );
  const [contactOverviewOpen, setContactOverviewOpen] = usePageState(
    'shell:contact-overview-detail',
    false,
    pageValue.boolean,
  );
  const [selectedContactId, setSelectedContactId] = usePageState<string | null>(
    'shell:contact',
    null,
    pageValue.optionalString,
  );
  const [expandedContact, setExpandedContact] = useState<Contact | undefined>();
  const [expandedGroup, setExpandedGroup] = useState<GroupConversation | undefined>();
  const [contactWorkspaceTab, setContactWorkspaceTab] = usePageState<ContactWorkspaceTab>(
    'shell:contact-detail',
    'profile',
    contactWorkspaceTabSchema,
  );
  const [selectedGroupConversationId, setSelectedGroupConversationId] = usePageState<string | null>(
    'shell:group',
    null,
    pageValue.optionalString,
  );
  const [activeConversationId, setActiveConversationId] = usePageState<string | null>(
    'shell:conversation',
    initialActiveConversationId,
    pageValue.optionalString,
  );
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    loadLayoutNumber(sidebarWidthStorageKey, DEFAULT_SIDEBAR_WIDTH, 220, 520),
  );
  const backStateRef = useRef<ShellSelectionState>({
    activeConversationId,
    contactNotice,
    contactOverviewOpen,
    selectedContactId,
    selectedGroupConversationId,
    view,
  });
  const onReadConversationRef = useRef(onReadConversation);
  const restoreRef = useRef<(selection?: Partial<ShellSelectionState>) => () => void>(
    () => () => {},
  );
  // 连续查看不同资料时保留最初的外部来源，主动切栏目或选目录对象后清除。
  const profileReturn = useRef<(() => void) | null>(null);
  const mobileDetailReturns = useRef<Array<() => void>>([]);
  restoreRef.current = (selection) => {
    const snapshot = {
      activeConversationId,
      contactNotice,
      selectedContactId,
      selectedGroupConversationId,
      view,
      contactTab,
      contactDetailTab,
      contactWorkspaceTab,
      contactOverviewOpen,
      expandedContact,
      expandedGroup,
      profileReturn: profileReturn.current,
      query,
      ...selection,
    };
    return () => {
      profileReturn.current = snapshot.profileReturn;
      setView(snapshot.view);
      setActiveConversationId(snapshot.activeConversationId);
      setContactNotice(snapshot.contactNotice);
      setSelectedContactId(snapshot.selectedContactId);
      setSelectedGroupConversationId(snapshot.selectedGroupConversationId);
      setContactTab(snapshot.contactTab);
      setContactDetailTab(snapshot.contactDetailTab);
      setContactWorkspaceTab(snapshot.contactWorkspaceTab);
      setContactOverviewOpen(snapshot.contactOverviewOpen);
      setExpandedContact(snapshot.expandedContact);
      setExpandedGroup(snapshot.expandedGroup);
      setQuery(snapshot.query);
    };
  };
  const history = useMemo(() => {
    const push = (restore = restoreRef.current(), captureWorkspace = true) => {
      if (!isMobileNavigation()) return;
      const restoreWorkspace =
        captureWorkspace && isSingleColumnLayout() ? captureMobileReturn?.() : undefined;
      const back = () => {
        const index = mobileDetailReturns.current.indexOf(back);
        if (index < 0) return;
        mobileDetailReturns.current.splice(index, 1);
        remove();
        restore();
        restoreWorkspace?.();
      };
      const remove = pushMobileBack(back, () =>
        document.querySelector<HTMLElement>('.weq-web-shell .chat-main'),
      );
      mobileDetailReturns.current.push(back);
    };
    const replaceShell = () => {
      mobileDetailReturns.current = [];
      if (isMobileNavigation()) resetMobileRoot();
      else historyAdapter.replaceShell();
    };
    return {
      ...historyAdapter,
      replaceShell,
      restoreRootDetails: (nextView: MainView) => {
        if (!isMobileNavigation()) return;
        const current = backStateRef.current;
        if (nextView === 'messages' && current.activeConversationId) {
          push(() => setActiveConversationId(null), false);
        }
        if (nextView === 'contacts') {
          if (current.contactOverviewOpen) push(() => setContactOverviewOpen(false), false);
          if (current.contactNotice) push(() => setContactNotice(null), false);
          if (current.selectedContactId || current.selectedGroupConversationId) {
            push(() => {
              setSelectedContactId(null);
              setSelectedGroupConversationId(null);
            }, false);
          }
        }
      },
      pushShellDetail: () => (isMobileNavigation() ? push() : historyAdapter.pushShellDetail()),
      pushContactDirectoryDetail: () => {
        if (!isMobileNavigation()) return historyAdapter.pushShellDetail();
        // 横屏手机也使用返回栈。直接选目录对象不继承之前打开的通知、群交集或资料。
        const current = backStateRef.current;
        if (
          mobileDetailReturns.current.length &&
          (current.contactNotice ||
            current.contactOverviewOpen ||
            current.selectedContactId ||
            current.selectedGroupConversationId)
        )
          replaceShell();
        push(
          restoreRef.current({
            contactNotice: null,
            contactOverviewOpen: false,
            selectedContactId: null,
            selectedGroupConversationId: null,
          }),
        );
      },
      pushConversationDetail: (id: string) =>
        isMobileNavigation() ? push() : historyAdapter.pushConversationDetail(id),
    };
  }, [
    historyAdapter,
    captureMobileReturn,
    setActiveConversationId,
    setContactNotice,
    setContactOverviewOpen,
    setSelectedContactId,
    setSelectedGroupConversationId,
  ]);

  useEffect(() => {
    onReadConversationRef.current = onReadConversation;
  }, [onReadConversation]);

  useEffect(() => {
    backStateRef.current = {
      activeConversationId,
      contactNotice,
      contactOverviewOpen,
      selectedContactId,
      selectedGroupConversationId,
      view,
    };
  }, [
    activeConversationId,
    contactNotice,
    contactOverviewOpen,
    selectedContactId,
    selectedGroupConversationId,
    view,
  ]);

  useEffect(() => {
    if (view === 'messages' && activeConversationId) {
      onReadConversationRef.current?.(activeConversationId);
    }
  }, [activeConversationId, view]);

  useEffect(() => {
    if (isMobileNavigation()) return;
    function clearMobileDetailState(nextView: 'messages' | 'contacts') {
      backStateRef.current = { ...backStateRef.current, view: nextView };
      setView(nextView);
      if (nextView === 'messages') {
        backStateRef.current.activeConversationId = null;
        setActiveConversationId(null);
      } else {
        backStateRef.current.contactNotice = null;
        backStateRef.current.contactOverviewOpen = false;
        backStateRef.current.selectedContactId = null;
        backStateRef.current.selectedGroupConversationId = null;
        setSelectedContactId(null);
        setSelectedGroupConversationId(null);
        setContactNotice(null);
        setContactOverviewOpen(false);
      }
    }

    function returnToParentPage() {
      if (isMobileNavigation() || !history.isMobileShell()) {
        return;
      }

      const current = backStateRef.current;
      if (current.view === 'messages' && current.activeConversationId) {
        clearMobileDetailState('messages');
        window.setTimeout(() => clearMobileDetailState('messages'), 0);
        history.replaceShell();
        return;
      }

      if (
        current.view === 'contacts' &&
        (current.contactNotice ||
          current.contactOverviewOpen ||
          current.selectedContactId ||
          current.selectedGroupConversationId)
      ) {
        clearMobileDetailState('contacts');
        window.setTimeout(() => clearMobileDetailState('contacts'), 0);
        history.replaceShell();
      }
    }

    window.addEventListener('popstate', returnToParentPage);
    return () => window.removeEventListener('popstate', returnToParentPage);
  }, [
    history,
    setSelectedContactId,
    setSelectedGroupConversationId,
    setActiveConversationId,
    setContactOverviewOpen,
    setView,
    setContactNotice,
  ]);

  const listedConversation = useMemo(
    () => conversations.find((conversation) => conversation.id === activeConversationId),
    [activeConversationId, conversations],
  );
  // 目录刷新不等于关闭会话；保留最近打开的资料，返回重进也无需等待目录。
  const openedConversation = useRef<Conversation | undefined>(undefined);
  const activeConversation =
    listedConversation ??
    (openedConversation.current?.id === activeConversationId
      ? openedConversation.current
      : undefined);
  useLayoutEffect(() => {
    if (activeConversation) openedConversation.current = activeConversation;
  }, [activeConversation]);
  const selectedContact = useMemo(() => {
    if (activeContactDetailTab !== 'friends') return undefined;
    const local = contacts.find((contact) => contact.id === selectedContactId);
    const expanded = expandedContact?.id === selectedContactId ? expandedContact : undefined;
    return local && expanded
      ? {
          ...expanded,
          ...local,
          profileContext: expanded.profileContext,
        }
      : (local ?? expanded);
  }, [contacts, selectedContactId, expandedContact, activeContactDetailTab]);
  const selectedGroupConversation = useMemo(
    () =>
      activeContactDetailTab === 'groups'
        ? (conversations.find(
            (conversation): conversation is GroupConversation =>
              conversation.type === 'group' && conversation.id === selectedGroupConversationId,
          ) ?? (expandedGroup?.id === selectedGroupConversationId ? expandedGroup : undefined))
        : undefined,
    [conversations, selectedGroupConversationId, expandedGroup, activeContactDetailTab],
  );
  const mainOpen =
    view === 'messages'
      ? Boolean(activeConversation)
      : view === 'contacts'
        ? Boolean(
            selectedContact || selectedGroupConversation || contactNotice || contactOverviewOpen,
          )
        : false;

  const switchView = useCallback(
    (nextView: MainView, navigation?: ShellNavigation) => {
      if (navigation && isSingleColumnLayout()) {
        if (navigation === 'open' && view === nextView) return;
        history.pushShellDetail();
      } else {
        history.replaceShell();
      }
      profileReturn.current = null;
      if (navigation !== 'detail') history.restoreRootDetails(nextView);
      setView(nextView);
      if (isMobileNavigation() && navigation === 'detail' && nextView === 'messages') {
        setActiveConversationId(null);
      }
      if (nextView === 'messages' && !history.isMobileShell())
        setActiveConversationId(
          (current) =>
            current ??
            (history.shouldAutoSelectConversation()
              ? (conversations.find((conversation) => conversation.type !== 'merged')?.id ?? null)
              : null),
        );
    },
    [view, conversations, history, setActiveConversationId, setView],
  );

  const changeContactTab = useCallback(
    (tab: ContactTab) => {
      setContactDetailTab(activeContactDetailTab);
      setContactTab(tab);
      setContactNotice(null);
      if (!selectedContact && !selectedGroupConversation) setContactOverviewOpen(false);
    },
    [
      activeContactDetailTab,
      selectedContact,
      selectedGroupConversation,
      setContactDetailTab,
      setContactTab,
      setContactOverviewOpen,
      setContactNotice,
    ],
  );

  const openContactNotice = useCallback(
    (kind: ContactNoticeView) => {
      history.pushShellDetail();
      profileReturn.current = null;
      backStateRef.current = {
        ...backStateRef.current,
        contactNotice: kind,
        contactOverviewOpen: false,
        selectedContactId: null,
        selectedGroupConversationId: null,
        view: 'contacts',
      };
      setView('contacts');
      setContactNotice(kind);
      setContactOverviewOpen(false);
      setSelectedContactId(null);
      setSelectedGroupConversationId(null);
      onOpenContactNotice?.(kind);
    },
    [
      history,
      onOpenContactNotice,
      setSelectedContactId,
      setSelectedGroupConversationId,
      setContactOverviewOpen,
      setView,
      setContactNotice,
    ],
  );

  const openContactOverview = useCallback(() => {
    if (
      view === 'contacts' &&
      contactOverviewOpen &&
      !selectedContact &&
      !selectedGroupConversation
    )
      return;
    history.pushShellDetail();
    profileReturn.current = null;
    setView('contacts');
    setSelectedContactId(null);
    setSelectedGroupConversationId(null);
    setContactNotice(null);
    setContactOverviewOpen(true);
  }, [
    view,
    contactOverviewOpen,
    selectedContact,
    selectedGroupConversation,
    history,
    setView,
    setSelectedContactId,
    setSelectedGroupConversationId,
    setContactNotice,
    setContactOverviewOpen,
  ]);

  const selectConversation = useCallback(
    (conversationId: string) => {
      if (view === 'messages' && activeConversationId === conversationId) return;
      history.pushConversationDetail(conversationId);
      profileReturn.current = null;
      setView('messages');
      setActiveConversationId(conversationId);
    },
    [view, activeConversationId, history, setActiveConversationId, setView],
  );

  const selectContact = useCallback(
    (contact: Contact) => {
      history.pushContactDirectoryDetail();
      profileReturn.current = null;
      setContactNotice(null);
      setContactOverviewOpen(false);
      setSelectedContactId(contact.id);
      setContactDetailTab('friends');
      setContactWorkspaceTab('profile');
    },
    [
      history,
      setContactWorkspaceTab,
      setSelectedContactId,
      setContactDetailTab,
      setContactOverviewOpen,
      setContactNotice,
    ],
  );

  const selectGroup = useCallback(
    (conversationId: string) => {
      history.pushContactDirectoryDetail();
      profileReturn.current = null;
      setContactNotice(null);
      setContactOverviewOpen(false);
      setSelectedGroupConversationId(conversationId);
      setContactDetailTab('groups');
    },
    [
      history,
      setSelectedGroupConversationId,
      setContactDetailTab,
      setContactOverviewOpen,
      setContactNotice,
    ],
  );

  const openContactDetails = useCallback(
    (contact: Contact, tab: ContactWorkspaceTab = 'profile') => {
      const fromOverview = view === 'contacts' && contactOverviewOpen;
      history.pushShellDetail();
      if (view !== 'contacts') profileReturn.current = restoreRef.current();
      setView('contacts');
      if (!fromOverview) {
        setContactTab('friends');
        setContactOverviewOpen(false);
        if (!isSingleColumnLayout()) setQuery('');
      }
      setContactDetailTab('friends');
      setContactNotice(null);
      setExpandedContact(contact);
      setSelectedContactId(contact.id);
      setContactWorkspaceTab(tab);
    },
    [
      view,
      history,
      contactOverviewOpen,
      setContactTab,
      setContactDetailTab,
      setContactWorkspaceTab,
      setQuery,
      setSelectedContactId,
      setContactOverviewOpen,
      setView,
      setContactNotice,
    ],
  );

  const openGroupDetails = useCallback(
    (conversation: GroupConversation) => {
      const fromOverview = view === 'contacts' && contactOverviewOpen;
      history.pushShellDetail();
      if (view !== 'contacts') profileReturn.current = restoreRef.current();
      setView('contacts');
      if (!fromOverview) {
        setContactTab('groups');
        setContactOverviewOpen(false);
        if (!isSingleColumnLayout()) setQuery('');
      }
      setContactDetailTab('groups');
      setContactNotice(null);
      setExpandedGroup(conversation);
      setSelectedGroupConversationId(conversation.id);
    },
    [
      view,
      history,
      contactOverviewOpen,
      setSelectedGroupConversationId,
      setQuery,
      setContactTab,
      setContactDetailTab,
      setContactOverviewOpen,
      setView,
      setContactNotice,
    ],
  );

  const openConversation = useCallback(
    (conversationId: string | null) => {
      if (conversationId) {
        history.pushConversationDetail(conversationId);
      } else {
        history.replaceShell();
      }
      profileReturn.current = null;
      setView('messages');
      setActiveConversationId(conversationId);
    },
    [history, setActiveConversationId, setView],
  );

  const updateSidebarWidth = useCallback(
    (width: number) => {
      setSidebarWidth(width);
      saveLayoutNumber(sidebarWidthStorageKey, width);
    },
    [sidebarWidthStorageKey],
  );

  const backContact = useCallback(() => {
    // 资料自身先完成草稿检查，再恢复紧邻的来源，不清空整条详情链。
    const mobileReturn = isMobileNavigation() && mobileDetailReturns.current.at(-1);
    if (mobileReturn) {
      mobileReturn();
      return;
    }
    const restore = profileReturn.current;
    profileReturn.current = null;
    setSelectedContactId(null);
    setSelectedGroupConversationId(null);
    setContactNotice(null);
    restore?.();
    history.replaceShell();
  }, [history, setSelectedContactId, setSelectedGroupConversationId, setContactNotice]);

  const backGroup = backContact;

  const backContactOverview = useCallback(() => {
    if (mobileBack()) return;
    setContactOverviewOpen(false);
    history.replaceShell();
  }, [history, setContactOverviewOpen]);

  const backContactNotice = useCallback(() => {
    if (mobileBack()) return;
    setContactNotice(null);
    history.replaceShell();
  }, [history, setContactNotice]);

  const backConversation = useCallback(() => {
    if (mobileBack()) return;
    setActiveConversationId(null);
    history.replaceShell();
  }, [history, setActiveConversationId]);

  return {
    activeConversation,
    activeConversationId,
    backContact,
    backContactNotice,
    backContactOverview,
    backConversation,
    backGroup,
    changeContactTab,
    contactNotice,
    contactOverviewOpen,
    contactTab,
    contactWorkspaceTab,
    setContactWorkspaceTab,
    mainOpen,
    openContactNotice,
    openContactOverview,
    openConversation,
    openContactDetails,
    openGroupDetails,
    profileReturnPending: view === 'contacts' && profileReturn.current !== null,
    query,
    selectContact,
    selectConversation,
    selectGroup,
    selectedContact,
    selectedContactId,
    selectedGroupConversation,
    selectedGroupConversationId,
    setActiveConversationId,
    setQuery,
    sidebarWidth,
    switchView,
    updateSidebarWidth,
    view,
  };
}
