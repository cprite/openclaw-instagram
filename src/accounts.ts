import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { CHANNEL_ID, type CoreConfig, type InstagramChannelConfig } from "./types.js";

export type ResolvedInstagramAccount = {
  accountId: string;
  name?: string;
  enabled: boolean;
  configured: boolean;
  cookiesFile: string;
  stateFile: string;
  config: InstagramChannelConfig;
};

function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value;
}

export function listInstagramAccountIds(cfg: CoreConfig): string[] {
  return cfg.channels?.[CHANNEL_ID] ? [DEFAULT_ACCOUNT_ID] : [];
}

export function resolveInstagramAccount(params: {
  cfg: CoreConfig;
  accountId?: string | null;
}): ResolvedInstagramAccount {
  const config = params.cfg.channels?.[CHANNEL_ID] ?? {};
  const directory = path.join(resolveStateDir(), "credentials", CHANNEL_ID);
  const cookiesFile = expandHome(config.cookiesFile?.trim() || path.join(directory, "cookies.json"));
  return {
    accountId: params.accountId?.trim() || DEFAULT_ACCOUNT_ID,
    name: config.name,
    enabled: config.enabled !== false,
    configured: params.cfg.channels?.[CHANNEL_ID] !== undefined && existsSync(cookiesFile),
    cookiesFile,
    stateFile: path.join(directory, "session.json"),
    config,
  };
}
