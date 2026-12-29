import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { SecretInput } from "openclaw/plugin-sdk/secret-input";

export const CHANNEL_ID = "instagram" as const;

/** Instagram tools for the agent, served by Open Instagram API that this plugin starts with the stored login. */
export type InstagramToolsConfig = {
  enabled?: boolean;
  /** Port of the local API on 127.0.0.1. Default 8791. */
  port?: number;
  /** Program that runs Open Instagram API. Default: `uvx open-instagram-api`, else an installed `open-instagram-api`. */
  command?: string;
};

export type InstagramChannelConfig = {
  name?: string;
  enabled?: boolean;
  /** The instagram.com cookies as a secret: a SecretRef, or the export text itself. */
  cookies?: SecretInput;
  /** Alternative to `cookies`: path of a cookie export file. */
  cookiesFile?: string;
  dangerouslyAllowNameMatching?: boolean;
  dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
  allowFrom?: Array<string | number>;
  respondToRequests?: boolean;
  /** Mark an allowed sender's message as seen as soon as it arrives. Default true. */
  markSeen?: boolean;
  /** Show progress as a reaction on the sender's message (thinking, tools, web, warning, refused). Default true. */
  statusReactions?: boolean;
  tools?: InstagramToolsConfig;
  minSendGapMs?: number;
  catchUpMinutes?: number;
  textChunkLimit?: number;
  defaultTo?: string;
};

export type CoreConfig = OpenClawConfig & { channels?: { instagram?: InstagramChannelConfig } };
