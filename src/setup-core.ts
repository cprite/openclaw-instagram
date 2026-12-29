import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";
import { createPatchedAccountSetupAdapter, type ChannelSetupAdapter } from "openclaw/plugin-sdk/setup-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { resolveInstagramAccount } from "./accounts.js";
import { CHANNEL_ID, type CoreConfig } from "./types.js";
import { parseCookieExport } from "./web/session.js";

export type InstagramSetupInput = { name?: string; cookiesFile?: string; allowFrom?: string[] };

export function instagramCredentialsDir(): string {
  return path.join(resolveStateDir(), "credentials", CHANNEL_ID);
}

export function defaultInstagramCookiesFile(): string {
  return path.join(instagramCredentialsDir(), "cookies.json");
}

export function expandInstagramPath(value: string): string {
  const trimmed = value.trim().replace(/^(['"])(.*)\1$/, "$2");
  return path.resolve(trimmed.startsWith("~/") ? path.join(homedir(), trimmed.slice(2)) : trimmed);
}

/** Returns a problem description, or undefined when the file is a usable instagram.com cookie export. */
export function describeCookieExportProblem(file: string): string | undefined {
  const resolved = expandInstagramPath(file);
  if (!existsSync(resolved)) {
    return `No file at ${resolved}`;
  }
  let cookies: Record<string, string>;
  try {
    cookies = parseCookieExport(readFileSync(resolved, "utf8"));
  } catch {
    return "Not a cookie export (expected the JSON or cookies.txt format of a browser cookie extension)";
  }
  if (!cookies.sessionid) {
    return 'No "sessionid" cookie in this file: export the cookies while signed in to instagram.com';
  }
  if (!cookies.ds_user_id || !cookies.csrftoken) {
    return 'The export is incomplete ("ds_user_id" or "csrftoken" is missing): export all instagram.com cookies';
  }
  return undefined;
}

/**
 * Reads a cookie export and returns the instagram.com cookies in the compact form the channel stores:
 * `{"name":"value"}`. The setup puts this text into `channels.instagram.cookies`, and OpenClaw moves it into its
 * secret storage and leaves a reference in the config.
 */
export function readInstagramCookieExport(file: string): string {
  return JSON.stringify(parseCookieExport(readFileSync(expandInstagramPath(file), "utf8")));
}

/**
 * Earlier versions kept a copy of the export in the state directory. Once the login is in secret storage that
 * copy is only a second place the cookies can leak from.
 */
export function removeLegacyInstagramCookieCopy(): boolean {
  const legacy = defaultInstagramCookiesFile();
  if (!existsSync(legacy)) {
    return false;
  }
  rmSync(legacy, { force: true });
  return true;
}

export const instagramSetupAdapter: ChannelSetupAdapter<InstagramSetupInput> = {
  ...createPatchedAccountSetupAdapter<InstagramSetupInput>({
    channelKey: CHANNEL_ID,
    ensureChannelEnabled: true,
    validateInput: ({ cfg, accountId, input }) => {
      if (input.cookiesFile) {
        return describeCookieExportProblem(input.cookiesFile) ?? null;
      }
      return resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId }).configured
        ? null
        : "Instagram needs a cookie export: pass --cookies-file <path>";
    },
    buildPatch: (input) => {
      const allowFrom = (input.allowFrom ?? []).map((entry) => entry.trim()).filter(Boolean);
      return {
        ...(input.cookiesFile ? { cookies: readInstagramCookieExport(input.cookiesFile) } : {}),
        ...(allowFrom.length > 0 ? { dmPolicy: "allowlist", allowFrom } : {}),
      };
    },
  }),
  singleAccountKeysToMove: [],
};

export const instagramSetupContract = defineChannelSetupContract({
  fields: {
    cookiesFile: {
      kind: "string",
      cli: {
        flags: "--cookies-file <path>",
        description: "Cookie export of instagram.com (JSON or cookies.txt) for the account",
      },
    },
  },
  legacyAdapter: instagramSetupAdapter,
});
