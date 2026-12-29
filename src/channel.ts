import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { createScopedDmSecurityResolver } from "openclaw/plugin-sdk/channel-config-helpers";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { identityEntryAuthenticationClassifier } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  createAccountStatusSink,
  defineChannelMessageAdapter,
  runPassiveAccountLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-status";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { listInstagramAccountIds, resolveInstagramAccount, type ResolvedInstagramAccount } from "./accounts.js";
import { InstagramChannelConfigSchema } from "./config-schema.js";
import { instagramIngressIdentity } from "./ingress-identity.js";
import { normalizeInstagramAllowEntry, normalizeInstagramTarget } from "./normalize.js";
import { INSTAGRAM_TEXT_LIMIT, sanitizeInstagramText } from "./send.js";
import { instagramSetupContract } from "./setup-core.js";
import { instagramSetupWizard } from "./setup-surface.js";
import { CHANNEL_ID, type CoreConfig } from "./types.js";

const meta = {
  id: CHANNEL_ID,
  label: "Instagram",
  selectionLabel: "Instagram (personal account, unofficial)",
  docsPath: "/channels/instagram",
  docsLabel: "instagram",
  blurb: "Chat with your agent over Instagram DMs. No Business account, no Meta app.",
  order: 90,
  detailLabel: "Instagram DMs",
  systemImage: "camera",
};

const instagramMessageAdapter = defineChannelMessageAdapter({
  id: CHANNEL_ID,
  durableFinal: { capabilities: { text: true, media: true, replyTo: true } },
  send: {
    text: async (ctx) => {
      const { sendMessageInstagram } = await import("./channel-runtime.js");
      const { target, ...sent } = await sendMessageInstagram(ctx.to, ctx.text, {
        cfg: ctx.cfg as CoreConfig,
        accountId: ctx.accountId ?? undefined,
        replyTo: ctx.replyToId ?? undefined,
        abortSignal: ctx.signal,
        onPlatformSendDispatch: ctx.onPlatformSendDispatch,
      });
      return { ...sent, target: { kind: "conversation" as const, id: target } };
    },
    media: async (ctx) => {
      const { sendMediaInstagram } = await import("./channel-runtime.js");
      const { target, ...sent } = await sendMediaInstagram(ctx.to, ctx.text, ctx.mediaUrl ?? "", {
        cfg: ctx.cfg as CoreConfig,
        accountId: ctx.accountId ?? undefined,
        abortSignal: ctx.signal,
        onPlatformSendDispatch: ctx.onPlatformSendDispatch,
        mediaLocalRoots: ctx.mediaLocalRoots,
        mediaReadFile: ctx.mediaReadFile,
      });
      return { ...sent, target: { kind: "conversation" as const, id: target } };
    },
  },
});

const resolveInstagramDmPolicy = createScopedDmSecurityResolver<ResolvedInstagramAccount>({
  channelKey: CHANNEL_ID,
  resolvePolicy: (account) => account.config.dmPolicy ?? "allowlist",
  resolveAllowFrom: (account) => account.config.allowFrom,
  policyPathSuffix: "dmPolicy",
  classifyEntryAuthentication: identityEntryAuthenticationClassifier(instagramIngressIdentity),
  normalizeEntry: (raw) => normalizeInstagramAllowEntry(raw),
});

export const instagramPlugin: ChannelPlugin<ResolvedInstagramAccount> = createChatChannelPlugin({
  base: {
    id: CHANNEL_ID,
    meta,
    capabilities: { chatTypes: ["direct"], media: true, blockStreaming: true },
    reload: { configPrefixes: ["channels.instagram"] },
    configSchema: InstagramChannelConfigSchema,
    setupContract: instagramSetupContract,
    setupWizard: instagramSetupWizard,
    config: {
      listAccountIds: (cfg) => listInstagramAccountIds(cfg as CoreConfig),
      resolveAccount: (cfg, accountId) => resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId }),
      defaultAccountId: () => DEFAULT_ACCOUNT_ID,
      isConfigured: (account) => account.configured,
      isEnabled: (account) => account.enabled,
      resolveAllowFrom: ({ cfg, accountId }) =>
        resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId }).config.allowFrom,
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: account.configured,
          extra: account.cookiesSource === "file" ? { cookiesFile: account.cookiesFile } : { cookies: account.cookiesSource },
        }),
    },
    agentPrompt: {
      messageToolHints: () => [
        "On Instagram you act as the account this channel is signed in to. The person writing to you is a different Instagram user who is messaging that account.",
        'When they say "you" or "your account" they mean the signed-in account; when they say "I", "me" or "my account" they mean themselves. Answer in the same terms: "I have 12 followers", not "you have 12 followers".',
        "Instagram direct messages are plain text. Reply with the answer only: no markdown, no notes about your plan or your tools.",
      ],
      inboundFormattingHints: () => ({
        text_markup: "plain text",
        rules: ["No markdown, tables or code fences.", "Keep replies short; long text is split into several messages."],
      }),
    },
    messaging: {
      targetPrefixes: ["instagram", "ig"],
      normalizeTarget: normalizeInstagramTarget,
      inferTargetChatType: () => "direct",
      targetResolver: { looksLikeId: (raw) => normalizeInstagramTarget(raw) !== undefined, hint: "<thread id>" },
    },
    message: instagramMessageAdapter,
    gateway: {
      startAccount: async (ctx) => {
        const account = ctx.account;
        const statusSink = createAccountStatusSink(ctx);
        if (!account.configured) {
          throw new Error("Instagram is not configured: run `openclaw channels add` and choose Instagram.");
        }
        if (account.cookiesSource === "secret" && account.cookies) {
          const { removeLegacyInstagramCookieCopy } = await import("./setup-core.js");
          if (removeLegacyInstagramCookieCopy()) {
            ctx.log?.info?.(`[${account.accountId}] removed the old cookie copy from the state folder; the login is in secret storage`);
          }
        }
        ctx.log?.info?.(`[${account.accountId}] starting Instagram provider`);
        const { monitorInstagramProvider } = await import("./channel-runtime.js");
        await runPassiveAccountLifecycle({
          abortSignal: ctx.abortSignal,
          start: async () => {
            const monitor = await monitorInstagramProvider({
              accountId: account.accountId,
              config: ctx.cfg as CoreConfig,
              runtime: ctx.runtime,
              abortSignal: ctx.abortSignal,
              statusSink,
            });
            let tools: { stop: () => Promise<void> } | undefined;
            if (account.config.tools?.enabled) {
              const { startInstagramToolsServer } = await import("./api-server.js");
              const { readFileSync } = await import("node:fs");
              tools = startInstagramToolsServer({
                cookies: account.cookies ?? readFileSync(account.cookiesFile, "utf8"),
                config: account.config.tools,
                log: {
                  info: (message) => ctx.log?.info?.(`[${account.accountId}] ${message}`),
                  warn: (message) => ctx.log?.warn?.(`[${account.accountId}] ${message}`),
                },
              });
            }
            return { monitor, tools };
          },
          stop: async ({ monitor, tools }) => {
            await tools?.stop();
            await monitor.stop();
          },
        });
      },
    },
  },
  pairing: {
    text: {
      idLabel: "instagramUserId",
      message: PAIRING_APPROVED_MESSAGE,
      normalizeAllowEntry: (entry) => normalizeInstagramAllowEntry(entry),
      notify: async () => {},
    },
  },
  security: { resolveDmPolicy: resolveInstagramDmPolicy },
  outbound: {
    base: {
      deliveryMode: "direct" as const,
      chunker: chunkTextForOutbound,
      chunkerMode: "markdown" as const,
      textChunkLimit: INSTAGRAM_TEXT_LIMIT,
      sanitizeText: ({ text }: { text: string }) => sanitizeInstagramText(text),
    },
    attachedResults: {
      channel: CHANNEL_ID,
      sendText: ({ onDeliveryResult: _onDeliveryResult, ...ctx }) => instagramMessageAdapter.send.text(ctx),
      sendMedia: ({ onDeliveryResult: _onDeliveryResult, mediaUrl, ...ctx }) =>
        instagramMessageAdapter.send.media({ ...ctx, mediaUrl: mediaUrl ?? "" }),
    },
  },
});
