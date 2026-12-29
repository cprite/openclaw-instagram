import type { InstagramDirect } from "./dm.js";
import type { InstagramWebSession } from "./session.js";

export type InstagramUserRef = { id: string; username: string; fullName?: string };

/** Instagram usernames: letters, digits, dots and underscores, up to 30 characters. */
export function normalizeInstagramUsername(raw: string): string | null {
  const name = raw
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
    .replace(/[/?#].*$/, "")
    .replace(/^@/, "")
    .toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(name) ? name : null;
}

/**
 * Finds the messaging ids of people by username among the account's chats (inbox and message requests).
 * Access lists use the messaging id, which Instagram only reveals inside chats, so a person must have a chat with
 * this account (one message is enough; it may still sit in requests) before their name can be resolved.
 */
export async function resolveInstagramSenders(
  direct: InstagramDirect,
  usernames: string[],
): Promise<Map<string, InstagramUserRef>> {
  const wanted = new Set(usernames.map((name) => normalizeInstagramUsername(name)).filter(Boolean) as string[]);
  const found = new Map<string, InstagramUserRef>();
  if (wanted.size === 0) {
    return found;
  }
  const { threads } = await direct.inbox();
  const requests = await direct.requests().catch(() => []);
  for (const thread of [...threads, ...requests]) {
    for (const user of thread.users) {
      const name = user.username?.toLowerCase();
      if (name && user.fbid && wanted.has(name) && !found.has(name)) {
        found.set(name, { id: user.fbid, username: name });
      }
    }
  }
  return found;
}

/** The account the cookie export belongs to. Throws InstagramSessionExpiredError when the login is no longer valid. */
export async function fetchInstagramSelf(session: InstagramWebSession): Promise<InstagramUserRef | null> {
  await session.bootstrap();
  const id = session.userId;
  return id ? { id, username: session.viewerUsername ?? id } : null;
}
