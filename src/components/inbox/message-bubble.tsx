"use client";

import { useState, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import type { Conversation, Message, MessageReaction } from "@/types";
import {
  Clock,
  Check,
  CheckCheck,
  XCircle,
  FileText,
  MapPin,
  LayoutTemplate,
  ImageOff,
  CornerDownLeft,
  Ban,
  Bot,
} from "lucide-react";
import { format } from "date-fns";
import { ReplyQuote } from "./reply-quote";
import { MessageReactions } from "./message-reactions";
import { failureReason } from "@/lib/whatsapp/failure-reason";
import type { SenderLabel } from "./sender-label";
import { AudioPlayer } from "./audio-player";
import { ContactCard } from "./contact-card";
import { isStickerMedia } from "@/lib/inbox/sticker";
import { isVCardText } from "@/lib/inbox/vcard";

interface MessageBubbleProps {
  message: Message;
  /** Pre-computed quote info for messages that reply to another. */
  reply?: { authorLabel: string; preview: string } | null;
  reactions?: MessageReaction[];
  currentUserId?: string;
  onToggleReaction?: (emoji: string) => void;
  /** Who sent an outbound bubble (see sender-label.ts). */
  senderLabel?: SenderLabel | null;
  /** Bold first line with the agent's name, as the customer saw it (show_agent_name on). */
  nameHeader?: string | null;
  /** Lets a received contact card jump to that contact's conversation. */
  onOpenConversation?: (conversation: Conversation) => void;
  /** Arrived while the thread was open: short fade/rise (none with reduced motion). */
  fresh?: boolean;
}

/**
 * Bubble frame per direction: radius + 2 px with the small corner on the
 * sender's side; outgoing on the primary fill, incoming on the card with a
 * hairline border. Exported for the variant test.
 */
export function bubbleFrameClass(direction: "in" | "out"): string {
  return direction === "out"
    ? "rounded-[calc(var(--radius)+2px)] rounded-br-[4px] bg-primary px-3 py-2 text-primary-foreground"
    : "rounded-[calc(var(--radius)+2px)] rounded-bl-[4px] border border-border bg-card px-3 py-2 text-foreground";
}

/** New-message entrance: 250 ms fade + 4 px rise; off under prefers-reduced-motion. */
export const FRESH_ITEM_CLASS =
  "animate-in fade-in-0 slide-in-from-bottom-1 duration-250 motion-reduce:animate-none";

// Delivery state is icon-only; the title/aria-label carry the words
// ("Sent", "Delivered"…) so the DOM translator can localize them.
function StatusIcon({
  status,
  reason,
}: {
  status: Message["status"];
  /** Meta's failure reason, shown as the failed icon's tooltip. */
  reason?: string | null;
}) {
  switch (status) {
    case "sending":
      return (
        <span title="Sending" aria-label="Sending" role="img">
          <Clock className="h-3 w-3 opacity-70" />
        </span>
      );
    case "sent":
      return (
        <span title="Sent" aria-label="Sent" role="img">
          <Check className="h-3 w-3 opacity-70" />
        </span>
      );
    case "delivered":
      return (
        <span title="Delivered" aria-label="Delivered" role="img">
          <CheckCheck className="h-3 w-3 opacity-70" />
        </span>
      );
    case "read":
      return (
        <span title="Read" aria-label="Read" role="img">
          <CheckCheck className="h-3 w-3" />
        </span>
      );
    case "failed":
      return (
        <span title={reason ?? "Failed"} aria-label="Failed" role="img">
          <XCircle className="h-3 w-3 text-red-400" />
        </span>
      );
    default:
      return null;
  }
}

function MediaUnavailable({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
      <ImageOff className="h-4 w-4 shrink-0 text-muted-foreground" />
      {/* Two text nodes on purpose: "Image" and "unavailable" are both
          dictionary keys, so each is translated on its own. */}
      <span>{label} unavailable</span>
    </div>
  );
}

function MediaImage({
  url,
  alt,
  sticker = false,
  onMime,
}: {
  url: string;
  alt: string;
  /** Render as a bare sticker (no bubble frame). */
  sticker?: boolean;
  /** Reports the fetched file's MIME type (proxied media has no extension). */
  onMime?: (mime: string) => void;
}) {
  // Proxy URLs need an authenticated fetch to create a blob URL; any other URL is used as is.
  const proxied = url.startsWith("/api/whatsapp/media/");
  const [blobSrc, setBlobSrc] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [blobLoading, setBlobLoading] = useState(true);
  // A new url drops the old (revoked) blob so a broken image never shows.
  const [prevUrl, setPrevUrl] = useState(url);
  if (prevUrl !== url) {
    setPrevUrl(url);
    setBlobSrc(null);
    setError(false);
    setBlobLoading(true);
  }
  const onMimeRef = useRef(onMime);
  useEffect(() => {
    onMimeRef.current = onMime;
  });

  useEffect(() => {
    if (!url || !proxied) return;
    let cancelled = false;
    let blobUrl: string | null = null;
    (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error("Failed to load media");
        const blob = await res.blob();
        if (cancelled) return;
        blobUrl = URL.createObjectURL(blob);
        setBlobSrc(blobUrl);
        if (blob.type) onMimeRef.current?.(blob.type);
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setBlobLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [url, proxied]);

  const src = proxied ? blobSrc : url;
  const loading = url ? proxied && blobLoading : true;

  if (error) {
    return (
      <div className="flex h-40 w-60 items-center justify-center rounded-lg bg-muted">
        <ImageOff className="h-8 w-8 text-muted-foreground" />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex h-40 w-60 items-center justify-center rounded-lg bg-muted">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <img
      src={src ?? ""}
      alt={alt}
      className={
        sticker
          ? "h-[140px] w-[140px] object-contain"
          : "max-h-64 max-w-60 rounded-lg object-cover"
      }
      data-sticker={sticker ? "" : undefined}
      onError={() => setError(true)}
    />
  );
}

function MessageContent({
  message,
  isAgent,
  sticker,
  onImageMime,
  onOpenConversation,
}: {
  message: Message;
  /** Outbound bubbles sit on the primary fill — badges must invert. */
  isAgent: boolean;
  sticker: boolean;
  onImageMime: (mime: string) => void;
  onOpenConversation?: (conversation: Conversation) => void;
}) {
  switch (message.content_type) {
    case "text":
      if (isVCardText(message.content_text)) {
        return (
          <ContactCard
            text={message.content_text ?? ""}
            onOpenConversation={onOpenConversation}
          />
        );
      }
      return (
        <p className="whitespace-pre-wrap break-words text-sm" data-no-translate>
          {message.content_text}
        </p>
      );

    case "image":
      return (
        <div>
          {message.media_url ? (
            <MediaImage
              url={message.media_url}
              alt={sticker ? "Sticker" : "Shared image"}
              sticker={sticker}
              onMime={onImageMime}
            />
          ) : (
            <MediaUnavailable label="Image" />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm" data-no-translate>
              {message.content_text}
            </p>
          )}
        </div>
      );

    case "video":
      return (
        <div>
          {message.media_url ? (
            <video
              src={message.media_url}
              controls
              className="max-h-64 max-w-60 rounded-lg"
            />
          ) : (
            <MediaUnavailable label="Video" />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm" data-no-translate>
              {message.content_text}
            </p>
          )}
        </div>
      );

    case "audio":
      return (
        <div>
          {message.media_url ? (
            <AudioPlayer src={message.media_url} />
          ) : (
            <MediaUnavailable label="Audio" />
          )}
        </div>
      );

    case "document":
      if (!message.media_url) {
        return <MediaUnavailable label={message.content_text || "Document"} />;
      }
      return (
        <a
          href={message.media_url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm hover:bg-muted"
        >
          <FileText className="h-5 w-5 shrink-0 text-muted-foreground" />
          <span className="truncate" data-no-translate={message.content_text ? true : undefined}>
            {message.content_text || "Document"}
          </span>
        </a>
      );

    case "template":
      // Outbound templates sit on the primary fill, where the old
      // `bg-primary/20 text-primary` chip was invisible; paired with a
      // null content_text that rendered an empty bubble (wacrm #483).
      // Invert on the primary fill, and fall back to the template name
      // for legacy rows stored without a body.
      return (
        <div>
          <span
            className={cn(
              "mb-1 inline-flex items-center gap-1 text-[11px]",
              isAgent ? "text-primary-foreground/80" : "text-muted-foreground",
            )}
          >
            <LayoutTemplate className="h-3 w-3" />
            Template
          </span>
          {message.content_text ? (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm" data-no-translate>
              {message.content_text}
            </p>
          ) : (
            message.template_name && (
              <p
                className="mt-1 break-words text-sm italic opacity-80"
                data-no-translate
              >
                {message.template_name}
              </p>
            )
          )}
        </div>
      );

    case "location":
      return (
        <div className="flex items-center gap-2 text-sm">
          <MapPin className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span data-no-translate={message.content_text ? true : undefined}>
            {message.content_text || "Location shared"}
          </span>
        </div>
      );

    case "interactive": {
      // Customer tapped a reply button or list row on a message the bot
      // sent. We show the tapped option's title (already in content_text,
      // set by parseMessageContent in the webhook) with a small affordance
      // so agents reading the inbox can tell at a glance that this is a
      // tap rather than the customer typing the same words.
      return (
        <div className="flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <CornerDownLeft className="h-3 w-3" />
            Button reply
          </span>
          <p
            className="whitespace-pre-wrap break-words text-sm"
            data-no-translate={message.content_text ? true : undefined}
          >
            {message.content_text || "[Interactive reply]"}
          </p>
        </div>
      );
    }

    default:
      return (
        <p
          className="whitespace-pre-wrap break-words text-sm"
          data-no-translate={message.content_text ? true : undefined}
        >
          {message.content_text || "[Unsupported message type]"}
        </p>
      );
  }
}

export function MessageBubble({
  message,
  reply,
  reactions,
  currentUserId,
  onToggleReaction,
  senderLabel,
  nameHeader,
  onOpenConversation,
  fresh = false,
}: MessageBubbleProps) {
  // Stickers are WebP images without a caption: bare image, no bubble frame.
  // Proxied (Meta) media has no file extension, so the fetched MIME decides.
  const [imageMime, setImageMime] = useState<string | null>(null);
  const sticker = isStickerMedia({
    contentType: message.content_type,
    caption: message.content_text,
    url: message.media_url,
    mime: imageMime,
  });
  const isAgent = message.sender_type === "agent" || message.sender_type === "bot";
  const time = format(new Date(message.created_at), "HH:mm");
  const failure = isAgent ? failureReason(message) : null;
  // Deleted for everyone on WhatsApp: the content stays readable for the
  // team, struck through, with who deleted it.
  const revoked = !!message.revoked_at;
  const revokedText =
    message.revoked_by === "phone" ? "Deleted from the phone" : "Deleted by customer";
  const label = isAgent ? senderLabel : null;

  // Row alignment + width cap are owned by <MessageActions> so its hover
  // group matches the bubble's content area, not the full row.
  return (
    <div
      className={cn(
        "flex flex-col",
        isAgent ? "items-end" : "items-start",
        fresh && FRESH_ITEM_CLASS,
      )}
      data-fresh={fresh ? "" : undefined}
    >
      <div
        className={cn(
          "relative",
          sticker ? "px-1 py-0.5 text-foreground" : bubbleFrameClass(isAgent ? "out" : "in"),
        )}
        data-sticker={sticker ? "" : undefined}
        data-bubble={isAgent ? "out" : "in"}
      >
        {reply && (
          <ReplyQuote
            authorLabel={reply.authorLabel}
            preview={reply.preview}
            onPrimary={isAgent}
          />
        )}
        <div
          className={cn(revoked && "line-through decoration-1 opacity-60")}
          data-revoked={revoked ? "" : undefined}
        >
          {isAgent && nameHeader && !sticker && (
            <p className="text-sm font-semibold" data-agent-name-header data-no-translate>
              {nameHeader}:
            </p>
          )}
          <MessageContent
            message={message}
            isAgent={isAgent}
            sticker={sticker}
            onImageMime={setImageMime}
            onOpenConversation={onOpenConversation}
          />
        </div>
        {revoked && (
          <p
            className={cn(
              "mt-1 flex items-center gap-1 text-[10px] font-medium italic",
              isAgent ? "text-primary-foreground/80" : "text-muted-foreground",
            )}
          >
            <Ban className="h-3 w-3 shrink-0" aria-hidden />
            <span>{revokedText}</span>
          </p>
        )}
        <div
          className={cn(
            "mt-1 flex items-center gap-1",
            isAgent ? "justify-end" : "justify-start",
          )}
        >
          {label && (
            <>
              <span
                className={cn("max-w-40 truncate text-[10px]", sticker ? "text-muted-foreground" : "text-primary-foreground/80")}
                title={label.hint ?? (label.translate ? undefined : label.text)}
                data-sender-kind={label.kind}
                {...(label.translate ? {} : { "data-no-translate": true })}
              >
                {label.kind === "ai" && <Bot className="mr-0.5 inline h-3 w-3 align-[-2px]" aria-hidden />}
                {label.text}
              </span>
              <span aria-hidden className="text-[10px] text-primary-foreground/50">
                ·
              </span>
            </>
          )}
          <span
            className={cn(
              "text-[10px]",
              // Outbound bubbles sit on the primary fill, so the
              // timestamp must read against that (not the neutral
              // foreground) — otherwise it goes low-contrast in light
              // mode. Inbound bubbles use the muted surface.
              isAgent && !sticker ? "text-primary-foreground/70" : "text-muted-foreground",
            )}
          >
            {time}
          </span>
          {isAgent && <StatusIcon status={message.status} reason={failure} />}
        </div>
      </div>
      {failure && (
        <p
          className="mt-0.5 max-w-full px-1 text-[10px] leading-tight text-muted-foreground"
          title={failure}
        >
          {/* Separate nodes: "Not delivered" is a dictionary key; Meta's
              reason is English from the API and stays as sent. */}
          <span>Not delivered</span>:{" "}
          <span data-no-translate>{failure}</span>
        </p>
      )}
      {reactions && reactions.length > 0 && onToggleReaction && (
        <MessageReactions
          reactions={reactions}
          currentUserId={currentUserId}
          onToggle={onToggleReaction}
        />
      )}
    </div>
  );
}
