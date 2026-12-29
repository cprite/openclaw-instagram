import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { hasConfiguredSecretInput, normalizeSecretInputString } from "openclaw/plugin-sdk/secret-input";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { CHANNEL_ID, type CoreConfig, type InstagramChannelConfig } from "./types.js";

export type ResolvedInstagramAccount = {
  accountId: string;
  name?: string;
  enabled: boolean;
  configured: boolean;
  /** Where the login comes from: secret storage, a cookie export file, or nowhere yet. */
  cookiesSource: "secret" | "file" | "none";
  /** The cookie text when the secret is available in this process (the Gateway resolves it; the CLI may not). */
  cookies?: string;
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
  const cookies = normalizeSecretInputString(config.cookies);
  const hasSecret = Boolean(cookies) || hasConfiguredSecretInput(config.cookies, params.cfg.secrets?.defaults);
  const cookiesSource = hasSecret ? "secret" : existsSync(cookiesFile) ? "file" : "none";
  return {
    accountId: params.accountId?.trim() || DEFAULT_ACCOUNT_ID,
    name: config.name,
    enabled: config.enabled !== false,
    configured: params.cfg.channels?.[CHANNEL_ID] !== undefined && cookiesSource !== "none",
    cookiesSource,
    cookies: cookies || undefined,
    cookiesFile,
    stateFile: path.join(directory, "session.json"),
    config,
  };
}
