import { resolveInstagramAccount } from "./accounts.js";
import type { CoreConfig } from "./types.js";
import { InstagramDirect } from "./web/dm.js";
import { InstagramWebSession } from "./web/session.js";

const clients = new Map<string, { key: string; direct: InstagramDirect }>();

/** One Instagram client per account: realtime and sends share the same session and write pacing. */
export function instagramDirectFor(cfg: CoreConfig, accountId?: string | null): InstagramDirect {
  const account = resolveInstagramAccount({ cfg, accountId });
  if (account.cookiesSource === "secret" && !account.cookies) {
    throw new Error(
      "The Instagram login is kept in secret storage and is not available to this process. Run this through the Gateway.",
    );
  }
  const key = `${account.cookies ?? account.cookiesFile}\n${account.stateFile}`;
  const existing = clients.get(account.accountId);
  if (existing?.key === key) {
    return existing.direct;
  }
  const direct = new InstagramDirect(
    new InstagramWebSession({
      cookies: account.cookies,
      cookiesFile: account.cookiesFile,
      stateFile: account.stateFile,
    }),
  );
  clients.set(account.accountId, { key, direct });
  return direct;
}

export function forgetInstagramDirect(accountId: string): void {
  clients.delete(accountId);
}
