import { createChannelInboundEnvelopeBuilderAsync, toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import { resolveLoggerBackedRuntime } from "openclaw/plugin-sdk/extension-shared";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { saveRemoteMedia } from "openclaw/plugin-sdk/media-runtime";
import {
  deliverFormattedTextWithAttachments,
  isReasoningReplyPayload,
  type OutboundReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/status-helpers";
import { resolveInstagramAccount } from "./accounts.js";
import { forgetInstagramDirect, instagramDirectFor } from "./client-registry.js";
import { createInstagramIngressSubject, instagramIngressIdentity } from "./ingress-identity.js";
import {
  createInstagramIngressMonitor,
  type InstagramIngressDispatchResult,
  type InstagramIngressLifecycle,
} from "./instagram-ingress.js";
import { getInstagramRuntime } from "./runtime.js";
import { sanitizeInstagramText, sendMessageInstagram } from "./send.js";
import { createInstagramStatusReactions } from "./status-reactions.js";
import { CHANNEL_ID, type CoreConfig } from "./types.js";
import type { InstagramDirect, InstagramMessage, InstagramThread } from "./web/dm.js";
import { runInstagramRealtime } from "./web/realtime.js";
import { InstagramSessionExpiredError } from "./web/session.js";

type InstagramMonitorOptions = {
  accountId?: string;
  config?: CoreConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
  direct?: InstagramDirect;
};

const COMPACTION_NOTICE =
  "One moment: this conversation has grown long, so I'm condensing the earlier part before I answer.";
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 120_000;
const THREAD_TTL_MS = 10 * 60_000;

export function describeInstagramMessage(message: InstagramMessage): string {
  const parts: string[] = [];
  if (message.text?.trim()) {
    parts.push(message.text.trim());
  }
  if (message.share?.url) {
    parts.push(`[shared ${message.kind}: ${message.share.url}]`);
  }
  return parts.join("\n");
}

export async function monitorInstagramProvider(
  opts: InstagramMonitorOptions,
): Promise<{ stop: () => Promise<void> }> {
  const core = getInstagramRuntime();
  const cfg = opts.config ?? (core.config.current() as CoreConfig);
  const account = resolveInstagramAccount({ cfg, accountId: opts.accountId });
  const runtime: RuntimeEnv = resolveLoggerBackedRuntime(opts.runtime, core.logging.getChildLogger());
  const logger = core.logging.getChildLogger({ channel: CHANNEL_ID, accountId: account.accountId });
  if (!account.configured) {
    throw new Error("Instagram is not configured: run `openclaw channels add` and choose Instagram.");
  }
  const direct = opts.direct ?? instagramDirectFor(cfg, account.accountId);
  const monitorAbort = new AbortController();
  const abortSignal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, monitorAbort.signal]) : monitorAbort.signal;

  const threads = new Map<string, { thread: InstagramThread; at: number }>();
  const threadInfo = async (threadId: string): Promise<InstagramThread> => {
    const cached = threads.get(threadId);
    if (cached && Date.now() - cached.at < THREAD_TTL_MS) {
      return cached.thread;
    }
    const thread = await direct.thread(threadId);
    threads.set(threadId, { thread, at: Date.now() });
    return thread;
  };

  const deliverReply = async (threadId: string, payload: OutboundReplyPayload) => {
    if (isReasoningReplyPayload(payload)) {
      return;
    }
    await deliverFormattedTextWithAttachments({
      payload: { ...payload, text: sanitizeInstagramText(payload.text ?? "") },
      send: async ({ text, replyToId }) => {
        await sendMessageInstagram(threadId, text, { cfg, accountId: account.accountId, replyTo: replyToId, direct });
        opts.statusSink?.({ lastOutboundAt: Date.now() });
      },
    });
  };

  const dispatch = async (
    message: InstagramMessage,
    lifecycle: InstagramIngressLifecycle,
  ): Promise<InstagramIngressDispatchResult | void> => {
    if (abortSignal.aborted) {
      return { kind: "failed-retryable", error: new Error("Instagram monitor stopped before dispatch.") };
    }
    const senderId = message.senderFbid ?? "";
    if (message.isFromMe || !senderId || senderId === direct.session.viewerFbid) {
      return { kind: "completed" };
    }
    let thread: InstagramThread;
    try {
      thread = await threadInfo(message.threadId);
    } catch (error) {
      return { kind: "failed-retryable", error };
    }
    if (senderId === direct.session.viewerFbid) {
      return { kind: "completed" };
    }
    const senderName = message.senderUsername?.trim() || undefined;
    const senderDisplay = senderName ? `@${senderName} (${senderId})` : senderId;
    if (thread.isGroup) {
      runtime.log?.(`instagram: drop group thread ${message.threadId} (group chats are not supported)`);
      return { kind: "completed" };
    }
    if (thread.folder !== "inbox" && account.config.respondToRequests !== true) {
      runtime.log?.(`instagram: drop message request from ${senderDisplay} (respondToRequests=false)`);
      return { kind: "completed" };
    }
    const attachments = message.attachments.filter((attachment) => attachment.url);
    const rawBody = describeInstagramMessage(message);
    if (!rawBody && attachments.length === 0) {
      return { kind: "completed" };
    }
    opts.statusSink?.({ lastInboundAt: message.timestampMs || Date.now() });

    const pairing = createChannelPairingController({ core, channel: CHANNEL_ID, accountId: account.accountId });
    const dmPolicy = account.config.dmPolicy ?? "allowlist";
    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({ cfg, surface: CHANNEL_ID });
    const hasControlCommand = core.channel.text.hasControlCommand(rawBody, cfg);
    const route = resolveAgentRoute({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      peer: { kind: "direct", id: message.threadId },
    });
    const access = await core.channel.inbound.ingress
      .createResolver({
        channelId: CHANNEL_ID,
        accountId: account.accountId,
        identity: instagramIngressIdentity,
        cfg,
        readStoreAllowFrom: async () => await pairing.readAllowFromStore(),
      })
      .message({
        subject: createInstagramIngressSubject(message),
        conversation: { kind: "direct", id: message.threadId },
        contextBinding: {
          agentId: route.agentId,
          sessionKey: route.sessionKey,
          messageId: message.id,
          inboundEventKind: "user_request",
        },
        route: [],
        dmPolicy,
        policy: {
          mutableIdentifierMatching: account.config.dangerouslyAllowNameMatching === true ? "enabled" : "disabled",
          activation: { requireMention: false, allowTextCommands },
        },
        allowFrom: account.config.allowFrom,
        command: { allowTextCommands, hasControlCommand },
      });

    if (access.ingress.admission === "pairing-required") {
      await pairing.issueChallenge({
        senderId,
        senderIdLine: `Your Instagram id: ${senderId}`,
        meta: { name: senderName },
        sendPairingReply: async (text) => {
          await deliverReply(message.threadId, { text });
        },
        onReplyError: (error) => {
          runtime.error?.(`instagram: pairing reply failed for ${senderDisplay}: ${String(error)}`);
        },
      });
      runtime.log?.(`instagram: drop DM sender ${senderDisplay} (dmPolicy=${dmPolicy})`);
      return { kind: "completed" };
    }
    if (access.ingress.admission !== "dispatch") {
      runtime.log?.(
        `instagram: drop DM sender ${senderDisplay} (dmPolicy=${dmPolicy}); add "${senderId}" to channels.instagram.allowFrom to let them in`,
      );
      return { kind: "completed" };
    }
    if (lifecycle.abortSignal.aborted) {
      return { kind: "failed-retryable", error: lifecycle.abortSignal.reason };
    }

    // The sender is allowed in: show "Seen" at once, then report progress as a reaction on their message.
    if (account.config.markSeen !== false && thread.igThreadId) {
      void direct
        .markSeen(thread.igThreadId, message.id)
        .catch((error: unknown) => runtime.log?.(`instagram: mark seen failed: ${String(error).slice(0, 120)}`));
    }
    const status = createInstagramStatusReactions({
      direct,
      threadId: message.threadId,
      messageId: message.id,
      enabled: account.config.statusReactions !== false,
      onError: (error) => runtime.log?.(`instagram: status reaction failed: ${String(error).slice(0, 120)}`),
    });
    void status.controller.setThinking();
    let failed = false;
    let compactionNoticeSent = false;

    const fromLabel = senderName ? `@${senderName}` : senderId;
    const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({ cfg, route });
    const body = buildEnvelope({ channel: "Instagram", from: fromLabel, timestamp: message.timestampMs, body: rawBody });
    const media = toInboundMediaFacts(
      await Promise.all(
        attachments.map(async (attachment) => {
          const url = attachment.url as string;
          try {
            const saved = await saveRemoteMedia({ url, maxBytes: 20 * 1024 * 1024 });
            return { path: saved.path, url, contentType: saved.contentType, messageId: message.id };
          } catch (error) {
            runtime.log?.(`instagram: attachment download failed for ${message.id}: ${String(error).slice(0, 120)}`);
            return { url, messageId: message.id };
          }
        }),
      ),
    );
    const ctxPayload = core.channel.inbound.buildContext({
      channelIngress: access,
      channel: CHANNEL_ID,
      accountId: route.accountId,
      messageId: message.id,
      timestamp: message.timestampMs,
      from: `instagram:${senderId}`,
      sender: { id: senderId, name: senderName },
      conversation: { kind: "direct", id: message.threadId, label: fromLabel },
      route: {
        agentId: route.agentId,
        dmScope: route.dmScope,
        accountId: route.accountId,
        routeSessionKey: route.sessionKey,
      },
      reply: { to: `instagram:${message.threadId}`, originatingTo: `instagram:${message.threadId}` },
      message: { body, bodyForAgent: rawBody, rawBody, commandBody: rawBody },
      access: {
        commands: { authorized: access.commandAccess.authorized },
        mentions: { canDetectMention: false, wasMentioned: false },
      },
      ...(media.length > 0 ? { media } : {}),
    });
    await core.channel.inbound.dispatch({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      route: { agentId: route.agentId, sessionKey: route.sessionKey },
      ctxPayload,
      delivery: {
        deliver: async (payload) => {
          if ((payload as { isError?: boolean }).isError === true) {
            failed = true;
          }
          await deliverReply(message.threadId, payload);
        },
        onError: (error, info) => {
          failed = true;
          runtime.error?.(`instagram ${info.kind} reply failed: ${String(error)}`);
        },
      },
      replyPipeline: {},
      replyOptions: {
        ...bindIngressLifecycleToReplyOptions(lifecycle),
        disableBlockStreaming: true,
        // Tool start/finish signals are normally sent only to channels that show tool summaries; the status
        // reaction needs them although this channel shows none.
        allowToolLifecycleWhenProgressHidden: true,
        onToolStart: (payload) => {
          void status.controller.setTool(payload.name);
        },
        onItemEvent: (payload) => {
          if (payload.approvalId || /denied|blocked|rejected|forbidden/i.test(payload.status ?? "")) {
            status.prohibited();
          } else if (payload.name && payload.phase !== "end" && payload.phase !== "result") {
            void status.controller.setTool(payload.name);
          }
        },
        onCompactionStart: () => {
          void status.controller.setCompacting();
          if (!compactionNoticeSent) {
            compactionNoticeSent = true;
            void sendMessageInstagram(message.threadId, COMPACTION_NOTICE, { cfg, accountId: account.accountId, direct }).catch(
              (error: unknown) => runtime.log?.(`instagram: compaction notice failed: ${String(error).slice(0, 120)}`),
            );
          }
        },
        onCompactionEnd: () => {
          status.controller.cancelPending();
          void status.controller.setThinking();
        },
      },
      record: {
        onRecordError: (error) => {
          runtime.error?.(`instagram: failed updating session meta: ${String(error)}`);
        },
      },
    });
    // The answer is out: a warning or a "refused" mark stays on the message, a normal run leaves no reaction behind.
    if (failed) {
      await status.controller.setError();
    } else if (!status.isProhibited()) {
      await status.controller.clear();
    }
    return undefined;
  };

  const ingress = createInstagramIngressMonitor({ accountId: account.accountId, runtime, dispatch });

  const catchUpMinutes = Math.max(0, account.config.catchUpMinutes ?? 10);
  let cursorMs = Date.now() - catchUpMinutes * 60_000;
  const accept = async (message: InstagramMessage) => {
    if (!message.id || !message.threadId || message.isFromMe) {
      return;
    }
    cursorMs = Math.max(cursorMs, message.timestampMs);
    await ingress.accept(message);
    core.channel.activity.record({ channel: CHANNEL_ID, accountId: account.accountId, direction: "inbound", at: Date.now() });
  };
  const catchUp = async () => {
    for (const message of await direct.messagesSince(cursorMs, account.config.respondToRequests === true)) {
      await accept(message);
    }
  };

  const run = async () => {
    let delay = RECONNECT_MIN_MS;
    let first = true;
    while (!abortSignal.aborted) {
      try {
        await runInstagramRealtime(
          direct,
          {
            onOpen: () => {
              delay = RECONNECT_MIN_MS;
              opts.statusSink?.(channelReadyPatch());
              logger.info(`[${account.accountId}] connected to Instagram realtime`);
              if (!first || catchUpMinutes > 0) {
                void catchUp().catch((error: unknown) =>
                  logger.warn?.(`[${account.accountId}] Instagram catch-up failed: ${String(error)}`),
                );
              }
              first = false;
            },
            onMessage: accept,
          },
          abortSignal,
        );
      } catch (error) {
        if (abortSignal.aborted) {
          break;
        }
        const text = error instanceof Error ? error.message : String(error);
        opts.statusSink?.({ connected: false, lifecycle: "recovering", lastError: text });
        logger.warn?.(`[${account.accountId}] Instagram realtime lost: ${text}`);
        if (error instanceof InstagramSessionExpiredError) {
          delay = RECONNECT_MAX_MS;
        }
      }
      if (abortSignal.aborted) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }
  };

  await direct.session.bootstrap();
  ingress.start();
  const loop = run();

  let stopTask: Promise<void> | undefined;
  return {
    stop: () => {
      stopTask ??= (async () => {
        monitorAbort.abort();
        await loop.catch(() => undefined);
        await ingress.stop();
        forgetInstagramDirect(account.accountId);
      })();
      return stopTask;
    },
  };
}
