import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export const CHANNEL_ID = "instagram" as const;

export type InstagramChannelConfig = {
  name?: string;
  enabled?: boolean;
  cookiesFile?: string;
  dangerouslyAllowNameMatching?: boolean;
  dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
  allowFrom?: Array<string | number>;
  respondToRequests?: boolean;
  /** Mark an allowed sender's message as seen as soon as it arrives. Default true. */
  markSeen?: boolean;
  /** Show progress as a reaction on the sender's message (thinking, tools, web, warning, refused). Default true. */
  statusReactions?: boolean;
  minSendGapMs?: number;
  catchUpMinutes?: number;
  textChunkLimit?: number;
  defaultTo?: string;
};

export type CoreConfig = OpenClawConfig & { channels?: { instagram?: InstagramChannelConfig } };
