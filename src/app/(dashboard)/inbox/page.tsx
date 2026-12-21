"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { reportConversationFocus } from "@/lib/push/client";
import type {
  Conversation,
  Message,
  Contact,
  ConversationStatus,
} from "@/types";
import { useRealtime } from "@/hooks/use-realtime";
import { applyContactUpdate, useContactUpdates } from "@/hooks/use-contact-updates";
import { useAuth } from "@/hooks/use-auth";
import { ConversationList } from "@/components/inbox/conversation-list";
import { shouldInsertUnknown, type InboxListState } from "@/lib/inbox/list-query";
import { MessageThread } from "@/components/inbox/message-thread";
import { ShortcutsHelpDialog } from "@/components/inbox/shortcuts-help-dialog";
import { useInboxShortcuts } from "@/hooks/use-inbox-shortcuts";
import { readShortcutsEnabled, writeShortcutsEnabled } from "@/lib/inbox/shortcuts";
import { rememberRecent } from "@/lib/command-palette";
import { inboxConversationHref } from "@/lib/conversations/find-by-contact";
import { conversationHeaderActions } from "@/lib/conversations/header-actions";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  whatsappConnectionBanner,
  type WhatsAppBanner,
} from "@/lib/whatsapp/connection-banner";
import { useContactPanelOpen } from "@/hooks/use-contact-panel-open";
import { notifyStorageSnapshot, useStorageSnapshot } from "@/hooks/use-storage-snapshot";
import '@/lib/i18n-chunks/d-inbox';

export default function InboxPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get("c");

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  /**
   * `undefined` while loading, `null` when at least one WhatsApp channel
   * (official Cloud API or QR-code session) is connected, otherwise the
   * banner to show. See `whatsappConnectionBanner`.
   */
  const [whatsappBanner, setWhatsappBanner] = useState<
    WhatsAppBanner | null | undefined
  >(undefined);
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);
  /**
   * Bumped on every realtime message / conversation event; the list turns it
   * into a (debounced) refetch of the server-side tab badges + Radar chips.
   */
  const [countsToken, setCountsToken] = useState(0);
  const bumpCounts = useCallback(() => setCountsToken((n) => n + 1), []);

  const { accountId, user, preferences, accountRole } = useAuth();

  // Keyboard shortcuts (lib/inbox/shortcuts). Shift+A / "e" follow the thread
  // header's own rules: same role check, and Resolver only while not resolved.
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const storedShortcutsOn = useStorageSnapshot(() => readShortcutsEnabled(), true);
  // A choice made here wins even when storage is blocked.
  const [shortcutsOverride, setShortcutsOverride] = useState<boolean | null>(null);
  const shortcutsOn = shortcutsOverride ?? storedShortcutsOn;
  const handleShortcutsOn = useCallback((on: boolean) => {
    setShortcutsOverride(on);
    writeShortcutsEnabled(on);
    notifyStorageSnapshot();
  }, []);
  const headerActions = activeConversation
    ? conversationHeaderActions({
        role: accountRole,
        userId: user?.id,
        conversation: activeConversation,
        tasksEnabled: false,
      })
    : null;
  const canResolveActive = !!headerActions?.close.enabled && activeConversation?.status !== "closed";
  // "h" / palette "Adiar conversa atual…": the header's snooze rule (079).
  const canSnoozeActive = !!headerActions?.snooze.enabled;
  useInboxShortcuts(
    {
      hasActive: !!activeConversation,
      canClaim: !!headerActions?.claim.enabled,
      canResolve: canResolveActive,
      canSnooze: canSnoozeActive,
    },
    () => setShortcutsOpen(true),
    shortcutsOn,
  );
  /**
   * The list's active view + loaded window (lib/inbox/list-query). The list
   * only holds the pages the agent loaded, so a realtime row that is not in
   * it is merged only when it belongs to that view and sorts inside the
   * window — see `shouldInsertUnknown`.
   */
  const listStateRef = useRef<InboxListState | null>(null);
  /**
   * Conversation ids that had a realtime event while the list was loading a
   * view. The load's answer can predate those events (or replace patches
   * applied to the old rows), so once the list is ready they are refetched
   * and reconciled instead of being dropped.
   */
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const noteDuringLoad = useCallback((convId: string) => {
    if (!listStateRef.current?.ready) pendingIdsRef.current.add(convId);
  }, []);
  const canInsertUnknown = useCallback(
    (c: Conversation) => {
      const st = listStateRef.current;
      if (!st || !st.ready) return false;
      return shouldInsertUnknown(
        c,
        st.view,
        { hasMore: st.hasMore, boundary: st.boundary },
        { userId: user?.id ?? null, prefs: preferences, now: Date.now() },
      );
    },
    [user?.id, preferences],
  );

  // Desktop contact sidebar shown / hidden, remembered per user (the
  // thread header's toggle); hidden, the thread takes the width.
  const [contactPanelOpen, handleToggleContactPanel] = useContactPanelOpen(user?.id);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);
  const deepLinkFetchingRef = useRef(false);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT and the first-message-INSERT events both call into
  // hydrateConversation; the dedupe here keeps it at one refetch per
  // new conversation even when both events arrive within milliseconds.
  const hydratingConvIdsRef = useRef<Set<string>>(new Set());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  const activeIdRef = useRef<string | null>(null);
  useEffect(() => {
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
  }, [conversations]);

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(async (convId: string, refresh = false) => {
    if (hydratingConvIdsRef.current.has(convId)) return;
    hydratingConvIdsRef.current.add(convId);
    try {
      const supabase = createClient();
      const { data, error } = await supabase
        .from("conversations")
        .select("*, contact:contacts(*)")
        .eq("id", convId)
        .maybeSingle();
      if (error) {
        // Supabase errors have non-enumerable properties — log fields
        // explicitly so the console message isn't just `{}`.
        console.error("Failed to hydrate conversation:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        return;
      }
      if (!data) return;
      const fetched = data as Conversation;
      // A conversation that is not loaded joins the list only if it belongs
      // to the view on screen (checked again on the fresh row).
      const insertIfMissing = canInsertUnknown(fetched);
      setConversations((prev) => {
        const existing = prev.find((c) => c.id === fetched.id);
        if (existing) {
          // Already in state — keep its fields (a realtime UPDATE may
          // have landed while the fetch was in flight and patched
          // last_message_text / unread_count to fresher values than
          // the row we just read). Only backfill `contact`, which the
          // realtime payloads never carry. `refresh` (reconciling events
          // that arrived during a list load) takes the fetched row instead.
          return prev.map((c) =>
            c.id === fetched.id
              ? refresh
                ? {
                    ...c,
                    ...fetched,
                    contact: fetched.contact ?? c.contact,
                    unread_count: activeIdRef.current === c.id ? 0 : fetched.unread_count,
                  }
                : { ...c, contact: c.contact ?? fetched.contact }
              : c,
          );
        }
        return insertIfMissing ? [fetched, ...prev] : prev;
      });
    } finally {
      hydratingConvIdsRef.current.delete(convId);
    }
  }, [canInsertUnknown]);

  const handleListState = useCallback(
    (state: InboxListState) => {
      listStateRef.current = state;
      if (state.ready && pendingIdsRef.current.size > 0) {
        const ids = [...pendingIdsRef.current];
        pendingIdsRef.current.clear();
        for (const id of ids) void hydrateConversation(id, true);
      }
    },
    [hydrateConversation],
  );

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from("profiles")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappBanner(
          whatsappConnectionBanner({ officialStatus: null, qrStatus: null })
        );
        return;
      }

      // Two channels can carry the account's WhatsApp: the official
      // Cloud API (whatsapp_config) and the QR-code session
      // (wa_qr_sessions). Either one being connected clears the banner.
      const [{ data: official }, { data: qr }] = await Promise.all([
        supabase
          .from("whatsapp_config")
          .select("status")
          .eq("account_id", accountId)
          .maybeSingle(),
        supabase
          .from("wa_qr_sessions")
          .select("status")
          .eq("account_id", accountId)
          .maybeSingle(),
      ]);

      setWhatsappBanner(
        whatsappConnectionBanner({
          officialStatus: official?.status ?? null,
          qrStatus: qr?.status ?? null,
        })
      );
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const newMsg = event.new;

      if (event.eventType === "INSERT") {
        // Only new messages move the counts (status ticks do not).
        bumpCounts();
        noteDuringLoad(newMsg.conversation_id);
        // Add to messages if it belongs to active conversation
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          setMessages((prev) => {
            // Avoid duplicates
            if (prev.some((m) => m.id === newMsg.id)) return prev;
            // Replace optimistic message if it exists
            const withoutOptimistic = prev.filter(
              (m) => !m.id.startsWith("temp-")
            );
            return [...withoutOptimistic, newMsg];
          });
        }

        // Update conversation list preview. We need to know *synchronously*
        // whether the conv is already in state to decide between patching
        // the preview and triggering a hydrate — see the comment on
        // knownConvIdsRef for why a closure flag inside the updater would
        // always read false here.
        if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === newMsg.conversation_id
                ? {
                    ...c,
                    last_message_text: newMsg.content_text ?? "",
                    last_message_at: newMsg.created_at,
                    // Only the customer's messages are unread: our own
                    // sends, bots and phone echoes ("Celular") are not.
                    unread_count:
                      activeConversation?.id === newMsg.conversation_id
                        ? 0
                        : newMsg.sender_type === "customer"
                          ? c.unread_count + 1
                          : c.unread_count,
                  }
                : c,
            ),
          );
        }
        // A conversation that is not in the loaded pages is left alone here:
        // the conversations UPDATE the messages trigger emits right after
        // carries the whole row, and decides (without a fetch) whether it
        // belongs in the list.
      }

      if (event.eventType === "UPDATE") {
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [activeConversation, bumpCounts, noteDuringLoad]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;
      if (event.eventType === "INSERT" || event.eventType === "UPDATE") {
        bumpCounts();
        noteDuringLoad(conv.id);
      }

      if (event.eventType === "INSERT") {
        // Prepend immediately for snappy UX so the new conv shows in the
        // list right away, then hydrate to fill in the `contact` join
        // (realtime payloads never include joins). Skip both if we
        // already have the row — that shouldn't happen normally, but
        // out-of-order delivery would have us prepending a duplicate.
        if (!knownConvIdsRef.current.has(conv.id) && canInsertUnknown(conv)) {
          setConversations((prev) => {
            if (prev.some((c) => c.id === conv.id)) return prev;
            return [conv, ...prev];
          });
          hydrateConversation(conv.id);
        }
      }

      if (event.eventType === "UPDATE") {
        if (knownConvIdsRef.current.has(conv.id)) {
          // If this UPDATE is for the conv the user is currently viewing,
          // suppress the incoming unread_count — the user is reading it
          // RIGHT NOW, so any positive value would just flicker the badge
          // back on for the ~100ms it takes for the reset effect's server
          // UPDATE to round-trip. Non-active convs take the value as-is.
          const isActive = activeConversation?.id === conv.id;
          setConversations((prev) =>
            prev.map((c) =>
              c.id === conv.id
                ? {
                    ...c,
                    ...conv,
                    unread_count: isActive ? 0 : conv.unread_count,
                  }
                : c,
            ),
          );
        } else if (canInsertUnknown(conv)) {
          // UPDATE arrived before the INSERT (or after a missed INSERT), or
          // it is a conversation beyond the loaded pages that now belongs
          // in the list — fetch the row so it surfaces with its contact
          // joined. The patch contained in `conv` will already be
          // reflected in what the hydrate fetch returns.
          hydrateConversation(conv.id);
        }

        // Update active conversation if it changed
        if (activeConversation && conv.id === activeConversation.id) {
          setActiveConversation((prev) =>
            prev ? { ...prev, ...conv } : prev
          );
        }
      }
    },
    [activeConversation, hydrateConversation, canInsertUnknown, bumpCounts, noteDuringLoad]
  );

  // Contact photo / name changes (the QR gateway fills avatar_url a few
  // seconds after a message): patch the list, the open thread and the
  // panel in place — no refetch.
  const handleContactUpdate = useCallback((updated: Contact) => {
    setConversations((prev) => applyContactUpdate(prev, updated));
    setActiveContact((prev) =>
      prev && prev.id === updated.id ? { ...prev, ...updated } : prev,
    );
    setActiveConversation((prev) =>
      prev && prev.contact_id === updated.id
        ? { ...prev, contact: { ...prev.contact, ...updated } }
        : prev,
    );
  }, []);
  useContactUpdates(accountId, handleContactUpdate);

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  const { isConnected } = useRealtime({
    channelName: "inbox-realtime",
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: true,
  });

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Safety net while realtime is down. A socket that never reaches
   * SUBSCRIBED (proxy blocking WebSockets) or drops and never rejoins
   * (sleeping tab woken without a visibility change) would otherwise
   * leave the inbox frozen until F5 — poll the same resync path every
   * 30 s until the channel is up.
   */
  useEffect(() => {
    if (isConnected) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  /**
   * Push (spec round 2 §5): tell the server which conversation is on
   * screen so its inbound-message notifications are skipped for this
   * user. The server keeps the hint for 60 s, so re-send every 30 s
   * while the tab is visible; clear it when the thread is deselected,
   * the tab is hidden or the page unmounts.
   */
  const activeConversationId = activeConversation?.id ?? null;
  useEffect(() => {
    activeIdRef.current = activeConversationId;
  });
  useEffect(() => {
    if (!activeConversationId) {
      reportConversationFocus(null);
      return;
    }
    const send = () => {
      if (document.visibilityState === "visible") {
        reportConversationFocus(activeConversationId);
      } else {
        reportConversationFocus(null);
      }
    };
    send();
    const interval = window.setInterval(send, 30_000);
    document.addEventListener("visibilitychange", send);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", send);
      reportConversationFocus(null);
    };
  }, [activeConversationId]);

  /**
   * Manual refresh trigger for the thread-header refresh button.
   * Bumps the same resyncToken the reconnect / visibility paths use,
   * so it goes through the existing dedupe & refetch plumbing — no
   * separate code path to keep in sync.
   */
  const handleManualRefresh = useCallback(() => {
    setResyncToken((n) => n + 1);
  }, []);

  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      // The open thread is being read: its list row shows no badge.
      const activeId = activeConversation?.id;
      setConversations(
        activeId
          ? loaded.map((c) => (c.id === activeId ? { ...c, unread_count: 0 } : c))
          : loaded,
      );
      // A resync (reconnect / tab focus / manual refresh) must also
      // refresh the open thread's header — otherwise a status flip we
      // missed over realtime (e.g. the customer reopening a resolved
      // conversation) only shows after a full reload. The server's
      // unread_count is kept here so MessageThread's reset effect sees
      // it and clears it in the database.
      setActiveConversation((prev) => {
        if (!prev) return prev;
        const fresh = loaded.find((c) => c.id === prev.id);
        if (!fresh || fresh.updated_at === prev.updated_at) return prev;
        return { ...prev, ...fresh };
      });
      // The open conversation can be outside the loaded pages (deep link to
      // an old one): the list then cannot refresh its header on a resync,
      // so refetch that single row.
      if (activeId && !loaded.some((c) => c.id === activeId)) {
        void createClient()
          .from("conversations")
          .select("*")
          .eq("id", activeId)
          .maybeSingle()
          .then(({ data }) => {
            const fresh = data as Conversation | null;
            if (!fresh) return;
            setActiveConversation((prev) =>
              prev && prev.id === fresh.id && prev.updated_at !== fresh.updated_at
                ? { ...prev, ...fresh }
                : prev,
            );
          });
      }
      // Resolve a pending deep-link here rather than in an effect — this
      // is an event handler, so the setState calls below are allowed by
      // react-hooks/set-state-in-effect. Runs once per ?c=<id> URL value
      // via the ref, so realtime refreshes of the list can't snap the
      // user back to the deep-linked thread after they've navigated.
      if (
        deepLinkConvId &&
        autoSelectedForDeepLinkRef.current !== deepLinkConvId
      ) {
        // If the deep-linked conversation is already the active one
        // (e.g. because the user clicked it in the list and we
        // router.replace()'d the URL, which made the ConversationList
        // refetch and land us back here), do NOT re-apply it. Doing so
        // would setMessages([]) on a thread whose messages have
        // already been loaded by MessageThread — and because
        // conversationId didn't change, MessageThread wouldn't
        // refetch. The thread would read "No messages yet" until a
        // full page reload rehydrated state from scratch.
        if (activeConversation?.id === deepLinkConvId) {
          autoSelectedForDeepLinkRef.current = deepLinkConvId;
          return;
        }
        const selectDeepLink = (match: Conversation) => {
          setActiveConversation(match);
          setActiveContact(match.contact ?? null);
          setMessages([]);
          // Mirror the optimistic unread reset that handleSelectConversation
          // does — the user just deep-linked into this conv, treat that the
          // same as a click. Leaves activeConversation.unread_count alone so
          // the MessageThread reset effect still fires the server UPDATE.
          if (match.unread_count > 0) {
            setConversations((prev) =>
              prev.map((c) =>
                c.id === match.id ? { ...c, unread_count: 0 } : c,
              ),
            );
          }
        };
        const match = loaded.find((c) => c.id === deepLinkConvId);
        if (match) {
          autoSelectedForDeepLinkRef.current = deepLinkConvId;
          selectDeepLink(match);
        } else if (!deepLinkFetchingRef.current) {
          // The list only holds the first page: an old conversation opened
          // from a link (dashboard, push, ?c=) is fetched on demand. The
          // link counts as handled only once that succeeds, so a failed
          // fetch is retried on the next list load (resync).
          const linkedId = deepLinkConvId;
          deepLinkFetchingRef.current = true;
          void createClient()
            .from("conversations")
            .select("*, contact:contacts(*)")
            .eq("id", linkedId)
            .maybeSingle()
            .then(({ data, error }) => {
              deepLinkFetchingRef.current = false;
              if (error) return;
              // Something else was opened / closed meanwhile: leave it be.
              if (autoSelectedForDeepLinkRef.current !== null) return;
              autoSelectedForDeepLinkRef.current = linkedId;
              if (data) selectDeepLink(data as Conversation);
            });
        }
      }
    },
    [deepLinkConvId, activeConversation?.id]
  );

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      // Re-clicking the already-active conversation would clear the
      // messages array, but the fetch effect in MessageThread only re-runs
      // when conversationId changes — so messages would stay empty until
      // the user navigated away and back. Bail out early instead.
      if (activeConversation?.id === conv.id) return;
      rememberRecent(user?.id, {
        kind: "conversation",
        href: inboxConversationHref(conv.id),
        label: conv.contact?.name?.trim() || conv.contact?.phone || "",
      });
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages([]);
      // Optimistically clear the unread badge for this conv. The
      // server-side reset is fired by the unread-reset effect inside
      // MessageThread (which reads activeConversation.unread_count, not
      // the list copy — so we deliberately leave that intact below to
      // keep the effect firing), and the realtime UPDATE that comes
      // back will sync to 0 again as a no-op. Zeroing the list copy
      // here means the user sees the badge disappear the instant they
      // click instead of waiting for the round-trip — and it persists
      // even if the realtime UPDATE is dropped.
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id && c.unread_count > 0
            ? { ...c, unread_count: 0 }
            : c,
        ),
      );
      // Record the selection on the deep-link ref BEFORE we change the
      // URL. The router.replace below flips `deepLinkConvId`, which can
      // in turn cause ConversationList to refetch and eventually call
      // handleConversationsLoaded again. Without this line, the ref
      // still points at the previous value, the auto-select block
      // sees `ref !== deepLinkConvId`, fires a second time, and
      // clobbers the messages MessageThread just fetched.
      autoSelectedForDeepLinkRef.current = conv.id;
      // Reflect the selection in the URL so a refresh lands the user
      // back in the same thread, and so copy-paste links work. Use
      // replace() to avoid polluting browser history with every click.
      // Keep the Radar filter (?radar=) the agent arrived with, so the
      // list stays on "Aguardando" while they work through it.
      const radar = searchParams.get("radar");
      router.replace(
        `/inbox?c=${conv.id}${radar ? `&radar=${encodeURIComponent(radar)}` : ""}`,
        { scroll: false },
      );
    },
    [activeConversation?.id, router, searchParams, user?.id]
  );

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    const radar = searchParams.get("radar");
    router.replace(radar ? `/inbox?radar=${encodeURIComponent(radar)}` : "/inbox", {
      scroll: false,
    });
  }, [router, searchParams]);


  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages(loaded);
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, ...updates } : m))
      );
    },
    []
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      // Matched inside the updater: a row action finishing after the
      // selection moved on ("e" opens the next one) must not patch the
      // conversation that is open now.
      setActiveConversation((prev) => (prev && prev.id === conversationId ? { ...prev, status } : prev));
    },
    []
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      setActiveConversation((prev) =>
        prev && prev.id === conversationId
          ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
          : prev
      );
    },
    []
  );

  // Generic local patch (archive / unarchive — migration 056).
  const handleConversationPatch = useCallback(
    (conversationId: string, patch: Partial<Conversation>) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, ...patch } : c))
      );
      // Matched inside the updater: a snooze that moved the selection on
      // must not patch the conversation that is open now.
      setActiveConversation((prev) => (prev && prev.id === conversationId ? { ...prev, ...patch } : prev));
    },
    []
  );

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;

  return (
    <div
      className="-m-4 flex h-[calc(100vh-3.5rem)] flex-col overflow-hidden sm:-m-6"
      // Read by the command palette ("Resolver conversa atual", "Adiar conversa atual…").
      data-inbox-resolvable={canResolveActive || undefined}
      data-inbox-snoozable={canSnoozeActive || undefined}
    >
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappBanner && (
        <div
          className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2"
          data-banner={whatsappBanner.kind}
        >
          <WifiOff className="h-4 w-4 text-amber-400" />
          <p className="text-xs text-amber-400">{whatsappBanner.message}</p>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+. */}
        {/* `min-w-0` + `w-full` are load-bearing on phones: as the only
            visible pane the wrapper is `flex-1` with `min-width:auto`, so
            it sized itself to the list's min-content (the longest nowrap
            preview, ~530 px) and the tab strip + filters were pushed past
            the 375 px viewport and clipped by the parent's overflow-hidden.
            On lg+ the list is a fixed 320 px column again. */}
        <div
          className={cn(
            "flex h-full w-full min-w-0 flex-1 lg:w-auto lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex",
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
            countsToken={countsToken}
            onListStateChange={handleListState}
            onShowShortcuts={() => setShortcutsOpen(true)}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onConversationPatch={handleConversationPatch}
            onDeselect={handleCloseConversation}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex",
            hasActiveConv ? "flex" : "hidden lg:flex",
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onConversationPatch={handleConversationPatch}
            onBack={handleCloseConversation}
            resyncToken={resyncToken}
            onRefresh={handleManualRefresh}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            onOpenConversation={handleSelectConversation}
          />
        </div>

        {/* Right panel: Contact sidebar — wide desktop only (xl+), and only
            when the agent hasn't collapsed it via the thread-header toggle
            (#258). Between lg and xl (1024–1279 px) the nav (240) + list
            (320) + panel (280) would leave the thread just ~184 px, so the
            panel stays hidden there and the thread keeps the room; the
            toggle in the thread header is xl-only to match. On mobile it's
            always hidden. */}
        {contactPanelOpen && (
          <div className="hidden min-h-0 xl:flex">
            <ContactSidebar
              contact={activeContact}
              conversationId={activeConversation?.id ?? null}
              conversation={activeConversation}
              onOpenConversation={handleSelectConversation}
              onContactChanged={setActiveContact}
            />
          </div>
        )}
      </div>
      <ShortcutsHelpDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        enabled={shortcutsOn}
        onEnabledChange={handleShortcutsOn}
      />
    </div>
  );
}
