import { DmPolicySchema, buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import type { ChannelConfigUiHint } from "openclaw/plugin-sdk/core";
import { buildSecretInputSchema, registerSensitiveConfigSchema } from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";

const instagramChannelConfigUiHints = {
  "": {
    label: "Instagram",
    help: "Instagram direct messages for a personal account. Unofficial: it uses your instagram.com session, and Instagram may restrict accounts that are automated.",
  },
  dmPolicy: {
    label: "Instagram DM Policy",
    help: 'Who gets an answer: "allowlist" (default) answers only the ids in allowFrom, "pairing" sends unknown senders a pairing code, "open" answers everyone, "disabled" nobody.',
  },
  cookies: {
    label: "Instagram Cookies",
    help: "The instagram.com cookies of the account. The guided setup stores them in OpenClaw's secret storage and leaves a reference here.",
    sensitive: true,
  },
  cookiesFile: {
    label: "Instagram Cookies File",
    help: "Alternative to the stored cookies: path to a cookie export of instagram.com (JSON or cookies.txt) that you manage yourself.",
  },
  respondToRequests: {
    label: "Instagram Answer Message Requests",
    help: "Answer people whose message is still in the requests folder. Answering accepts the request.",
  },
  markSeen: {
    label: "Instagram Mark Seen",
    help: "Mark an allowed sender's message as seen as soon as it arrives (default on).",
  },
  statusReactions: {
    label: "Instagram Status Reactions",
    help: "Show the agent's progress as a reaction on the sender's message: thinking, tools, web, warning, refused (default on). Each change is one more action on the account.",
  },
  tools: {
    label: "Instagram Tools",
    help: "Run Open Instagram API with the stored login so the agent can use Instagram tools through the instagram MCP server.",
  },
  minSendGapMs: {
    label: "Instagram Minimum Send Gap",
    help: "Minimum pause between two outgoing messages, in milliseconds (default 1500).",
  },
  catchUpMinutes: {
    label: "Instagram Catch-Up Window",
    help: "At start, also answer messages that arrived in the last N minutes (default 10, 0 disables).",
  },
} satisfies Record<string, ChannelConfigUiHint>;

const InstagramConfigSchema = z
  .object({
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    cookies: registerSensitiveConfigSchema(buildSecretInputSchema().optional()),
    cookiesFile: z.string().optional(),
    dangerouslyAllowNameMatching: z.boolean().optional(),
    dmPolicy: DmPolicySchema.optional().default("allowlist"),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    respondToRequests: z.boolean().optional(),
    markSeen: z.boolean().optional(),
    statusReactions: z.boolean().optional(),
    tools: z
      .object({
        enabled: z.boolean().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        command: z.string().optional(),
      })
      .strict()
      .optional(),
    minSendGapMs: z.number().int().min(0).optional(),
    catchUpMinutes: z.number().min(0).optional(),
    textChunkLimit: z.number().int().min(100).optional(),
    defaultTo: z.string().optional(),
  })
  .strict();

export const InstagramChannelConfigSchema = buildChannelConfigSchema(InstagramConfigSchema, {
  uiHints: instagramChannelConfigUiHints,
});
