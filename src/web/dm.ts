import { InstagramWebError, offlineThreadingId, type InstagramWebSession } from "./session.js";

export type InstagramAttachment = { type?: string; url?: string; previewUrl?: string };

export type InstagramShare = { url?: string; shortcode?: string; author?: string; caption?: string };

export type InstagramMessage = {
  id: string;
  threadId: string;
  timestampMs: number;
  kind: "text" | "image" | "video" | "reel" | "post" | "story" | "profile" | "link" | "share" | "other";
  text?: string;
  attachments: InstagramAttachment[];
  share?: InstagramShare;
  senderFbid?: string;
  senderUsername?: string;
  isFromMe: boolean;
  repliedToMessageId?: string;
};

export type InstagramThread = {
  threadId: string;
  /** Instagram's long thread id; the "seen" call needs it. */
  igThreadId?: string;
  title?: string;
  isGroup: boolean;
  folder: string;
  lastActivityMs: number;
  users: Array<{ username?: string; fbid?: string }>;
};

type RawNode = Record<string, unknown>;

const asRecord = (value: unknown): RawNode => (value && typeof value === "object" ? (value as RawNode) : {});
const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : typeof value === "number" ? String(value) : undefined;

function classify(node: RawNode, content: RawNode): Pick<InstagramMessage, "kind" | "share"> {
  const xmas = content.xmas;
  const xma = content.xma && typeof content.xma === "object" ? asRecord(content.xma) : Array.isArray(xmas) ? asRecord(xmas[0]) : undefined;
  if (xma && Object.keys(xma).length > 0) {
    const url = asString(xma.target_url) ?? "";
    const preview = asRecord(xma.preview_image ?? xma.xmaPreviewImage);
    const decoration = (asString(preview.preview_image_decoration_type) ?? "").toUpperCase();
    const match = /instagram\.com\/(reels?|p|tv|stories)\/([^/?]+)/.exec(url);
    const path = match?.[1] ?? "";
    const kind =
      ["reel", "reels", "tv"].includes(path) || decoration === "REEL"
        ? "reel"
        : path === "p"
          ? "post"
          : path === "stories"
            ? "story"
            : /instagram\.com\/[A-Za-z0-9._]+\/?$/.test(url)
              ? "profile"
              : url
                ? "link"
                : "share";
    return {
      kind,
      share: {
        url: url || undefined,
        shortcode: match?.[2],
        author: asString(xma.header_title_text) ?? asString(xma.xmaHeaderTitle),
        caption: asString(content.xma_text_body),
      },
    };
  }
  const type = asString(node.content_type) ?? "";
  if (type === "TEXT") {
    return { kind: "text" };
  }
  if (["IMAGES", "IMAGE", "PHOTO"].includes(type)) {
    return { kind: "image" };
  }
  return { kind: type.includes("VIDEO") ? "video" : "other" };
}

export function normalizeInstagramMessage(node: RawNode, viewerFbid: string | undefined, threadId?: string): InstagramMessage {
  const content = asRecord(node.content);
  const sender = asRecord(node.sender);
  const attachments = (Array.isArray(content.attachments) ? content.attachments : []).map((entry) => {
    const attachment = asRecord(entry);
    return {
      type: asString(attachment.attachment_type),
      url: asString(attachment.attachment_cdn_url),
      previewUrl: asString(attachment.preview_cdn_url),
    };
  });
  const senderFbid = asString(node.sender_fbid);
  return {
    id: asString(node.message_id) ?? asString(node.id) ?? "",
    threadId: asString(node.thread_fbid) ?? threadId ?? "",
    timestampMs: Number(node.timestamp_ms ?? 0) || 0,
    ...classify(node, content),
    text: asString(node.text_body) ?? asString(content.text_body),
    attachments,
    senderFbid,
    senderUsername: asString(asRecord(sender.user_dict).username) ?? asString(sender.name),
    isFromMe: Boolean(viewerFbid) && senderFbid === viewerFbid,
    repliedToMessageId: asString(node.replied_to_message_id),
  };
}

function normalizeThread(raw: RawNode): InstagramThread {
  return {
    threadId: asString(raw.thread_fbid) ?? asString(raw.id) ?? "",
    igThreadId: asString(raw.thread_id),
    title: asString(raw.thread_title),
    isGroup: raw.is_group === true,
    folder: (asString(raw.system_folder) ?? asString(raw.messaging_folder_tag) ?? "inbox").toLowerCase(),
    lastActivityMs: Number(raw.last_activity_timestamp_ms ?? 0) || 0,
    users: (Array.isArray(raw.users) ? raw.users : []).map((entry) => {
      const user = asRecord(entry);
      return { username: asString(user.username), fbid: asString(user.interop_messaging_user_fbid) };
    }),
  };
}

const edges = (connection: unknown): RawNode[] =>
  (Array.isArray(asRecord(connection).edges) ? (asRecord(connection).edges as unknown[]) : []).map((edge) => asRecord(asRecord(edge).node));

export class InstagramDirect {
  constructor(readonly session: InstagramWebSession) {}

  private listVariables(): Record<string, unknown> {
    return {
      device_id_for_iris_subscription: this.session.deviceId,
      __relay_internal__pv__IGDIsProfessionalAccountGKrelayprovider: false,
      __relay_internal__pv__IGDPinnedThreadsRenderEnabledGKrelayprovider: true,
      __relay_internal__pv__IGDMaxUnreadMessagesCountrelayprovider: 5,
      __relay_internal__pv__IGDThreadListActionsEnabledGKrelayprovider: true,
    };
  }

  /** Runs the inbox query, which also registers this device for realtime and returns the resume sequence id. */
  async inbox(): Promise<{ threads: InstagramThread[]; sequenceId: number }> {
    const data = await this.session.graphql("PolarisDirectInboxQuery", this.listVariables());
    const mailbox = asRecord(data.get_slide_mailbox_for_iris_subscription);
    return {
      threads: edges(mailbox.threads_by_folder).map((node) => normalizeThread(asRecord(node.as_ig_direct_thread ?? node))),
      sequenceId: Number(mailbox.iris_inactive_subscription_uq_seq_id ?? 0) || 0,
    };
  }

  async requests(): Promise<InstagramThread[]> {
    const variables = this.listVariables();
    delete variables.__relay_internal__pv__IGDIsProfessionalAccountGKrelayprovider;
    variables.__relay_internal__pv__IGD30DayAgoTimestampMsrelayprovider = String(Date.now() - 30 * 86_400_000);
    const data = await this.session.graphql("PolarisDirectMessageRequestQuery", variables);
    const mailbox = asRecord(data.get_slide_mailbox_for_iris_subscription);
    return edges(mailbox.threads_by_folder).map((node) => normalizeThread(asRecord(node.as_ig_direct_thread ?? node)));
  }

  async thread(threadId: string): Promise<InstagramThread & { messages: InstagramMessage[] }> {
    const data = await this.session.graphql("IGDThreadDetailQuery", {
      min_uq_seq_id: null,
      thread_fbid: threadId,
      __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: false,
      __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20,
      __relay_internal__pv__IGDHideSeenWhenReadReceiptsOffGKrelayprovider: false,
      __relay_internal__pv__IGDSafetyNoticesWebEnabledrelayprovider: false,
    });
    const raw = asRecord(asRecord(data.get_slide_thread_nullable).as_ig_direct_thread);
    if (Object.keys(raw).length === 0) {
      throw new InstagramWebError(`Instagram thread ${threadId} was not found.`);
    }
    const viewer = asString(asRecord(raw.viewer).interop_messaging_user_fbid);
    if (viewer) {
      this.session.viewerFbid = viewer;
    }
    const messages = edges(raw.slide_messages)
      .map((node) => normalizeInstagramMessage(node, this.session.viewerFbid, threadId))
      .toSorted((a, b) => a.timestampMs - b.timestampMs);
    return { ...normalizeThread(raw), threadId, messages };
  }

  /** Messages from other people after `sinceMs`, found by re-reading every thread that changed since then. */
  async messagesSince(sinceMs: number, includeRequests: boolean): Promise<InstagramMessage[]> {
    const threads = [...(await this.inbox()).threads, ...(includeRequests ? await this.requests() : [])];
    const found: InstagramMessage[] = [];
    for (const summary of threads) {
      if (summary.lastActivityMs <= sinceMs) {
        continue;
      }
      const full = await this.thread(summary.threadId);
      found.push(...full.messages.filter((message) => message.timestampMs > sinceMs && !message.isFromMe));
    }
    return found.toSorted((a, b) => a.timestampMs - b.timestampMs);
  }

  async sendText(threadId: string, text: string, replyToMessageId?: string): Promise<{ messageId: string }> {
    const data = await this.session.graphql(
      "IGDirectTextSendMutation",
      {
        ig_thread_igid: threadId,
        offline_threading_id: offlineThreadingId(),
        recipient_igids: null,
        replied_to_client_context: null,
        replied_to_item_id: null,
        reply_to_message_id: replyToMessageId ?? null,
        sampled: null,
        text: { sensitive_string_value: text },
        mentions: [],
        mentioned_user_ids: [],
        commands: null,
        forwarded_from_thread_id: null,
        is_forwarded_from_own_message: null,
        send_attribution: "igd_web_chat_tab:in_thread",
      },
      { write: true },
    );
    const messageId = asString(asRecord(data.xig_direct_text_send_with_slide_messaging_response).message_id);
    if (!messageId) {
      throw new InstagramWebError("Instagram did not confirm the message.", data);
    }
    return { messageId };
  }

  /** Marks the chat as read up to this message, so the sender sees "Seen". */
  async markSeen(igThreadId: string, messageId: string): Promise<void> {
    await this.session.graphql(
      "useIGDMarkThreadAsReadMutation",
      { metadata: { ig_thread_igid: igThreadId }, data: { item_id: "", message_id: messageId } },
      { write: true, unpaced: true },
    );
  }

  /** Puts an emoji reaction on a message, or takes this account's reaction off again. */
  async react(threadId: string, messageId: string, emoji: string, remove = false): Promise<void> {
    await this.session.graphql(
      "IGDirectReactionSendMutation",
      {
        input: {
          emoji,
          item_id: "",
          message_id: messageId,
          reaction_status: remove ? "deleted" : "created",
          thread_id: threadId,
        },
      },
      { write: true, unpaced: true },
    );
  }

  async sendPhoto(threadId: string, jpeg: Uint8Array, fileName: string): Promise<{ messageId: string }> {
    const attachmentId = await this.session.uploadMessagePhoto(threadId, jpeg, fileName);
    const data = await this.session.graphql(
      "IGDirectMediaSendMutation",
      {
        attachment_fbid: attachmentId,
        thread_id: threadId,
        offline_threading_id: offlineThreadingId(),
        reply_to_message_id: null,
        forwarded_from_thread_id: null,
        is_forwarded_from_own_message: null,
      },
      { write: true },
    );
    const messageId = asString(asRecord(data.xig_direct_media_send_with_slide_messaging_response).message_id);
    if (!messageId) {
      throw new InstagramWebError("Instagram did not confirm the photo.", data);
    }
    return { messageId };
  }
}
