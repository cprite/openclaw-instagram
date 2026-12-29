import {
  createMessageReceiptFromOutboundResults,
  sanitizeForPlainText,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { sanitizeAssistantVisibleText, stripMarkdown } from "openclaw/plugin-sdk/text-chunking";
import { loadWebMedia, optimizeImageToJpeg } from "openclaw/plugin-sdk/web-media";
import { resolveInstagramAccount } from "./accounts.js";
import { instagramDirectFor } from "./client-registry.js";
import { normalizeInstagramTarget } from "./normalize.js";
import { getOptionalInstagramRuntime } from "./runtime.js";
import { CHANNEL_ID, type CoreConfig } from "./types.js";
import type { InstagramDirect } from "./web/dm.js";

export const INSTAGRAM_TEXT_LIMIT = 3800;
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;

type SendInstagramOptions = {
  cfg: CoreConfig;
  accountId?: string;
  replyTo?: string;
  abortSignal?: AbortSignal;
  onPlatformSendDispatch?: () => Promise<void>;
  direct?: InstagramDirect;
};

type InstagramMediaAccess = {
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
};

export type SendInstagramResult = { messageId: string; target: string; receipt: MessageReceipt };

export function sanitizeInstagramText(text: string): string {
  return stripMarkdown(sanitizeForPlainText(sanitizeAssistantVisibleText(text)));
}

export function splitInstagramText(text: string, limit = INSTAGRAM_TEXT_LIMIT): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const at = cut > limit / 2 ? cut : limit;
    pieces.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) {
    pieces.push(rest);
  }
  return pieces;
}

let sendChain: Promise<unknown> = Promise.resolve();
let lastSendAt = 0;

function paced<T>(gapMs: number, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  const run = sendChain.then(async () => {
    const wait = lastSendAt + gapMs - Date.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    signal?.throwIfAborted();
    try {
      return await task();
    } finally {
      lastSendAt = Date.now();
    }
  });
  sendChain = run.catch(() => undefined);
  return run;
}

function recordOutbound(accountId: string): void {
  getOptionalInstagramRuntime()?.channel.activity.record({
    channel: CHANNEL_ID,
    accountId,
    direction: "outbound",
  });
}

function toResult(messageId: string, target: string, kind: "text" | "media", replyTo?: string): SendInstagramResult {
  return {
    messageId,
    target,
    receipt: createMessageReceiptFromOutboundResults({
      results: [{ channel: CHANNEL_ID, messageId, conversationId: target }],
      kind,
      ...(replyTo ? { replyToId: replyTo } : {}),
    }),
  };
}

function requireTarget(to: string): string {
  const target = normalizeInstagramTarget(to);
  if (!target) {
    throw new Error(`Invalid Instagram target: ${to} (expected a thread id)`);
  }
  return target;
}

export async function sendMessageInstagram(
  to: string,
  text: string,
  opts: SendInstagramOptions,
): Promise<SendInstagramResult> {
  const account = resolveInstagramAccount({ cfg: opts.cfg, accountId: opts.accountId });
  const target = requireTarget(to);
  const prepared = sanitizeInstagramText(text).trim();
  if (!prepared) {
    throw new Error("Message must be non-empty for Instagram sends");
  }
  const direct = opts.direct ?? instagramDirectFor(opts.cfg, opts.accountId);
  let firstId: string | undefined;
  const pieces = splitInstagramText(prepared, account.config.textChunkLimit ?? INSTAGRAM_TEXT_LIMIT);
  for (const [index, piece] of pieces.entries()) {
    const sent = await paced(account.config.minSendGapMs ?? 1500, opts.abortSignal, async () => {
      await opts.onPlatformSendDispatch?.();
      opts.abortSignal?.throwIfAborted();
      return await direct.sendText(target, piece, index === 0 ? opts.replyTo : undefined);
    });
    firstId ??= sent.messageId;
    recordOutbound(account.accountId);
  }
  return toResult(firstId as string, target, "text", opts.replyTo);
}

export async function sendMediaInstagram(
  to: string,
  text: string,
  mediaUrl: string,
  opts: SendInstagramOptions & InstagramMediaAccess,
): Promise<SendInstagramResult> {
  const account = resolveInstagramAccount({ cfg: opts.cfg, accountId: opts.accountId });
  const target = requireTarget(to);
  const media = await loadWebMedia(mediaUrl, {
    maxBytes: MAX_PHOTO_BYTES,
    ...(opts.mediaLocalRoots ? { localRoots: opts.mediaLocalRoots } : {}),
    ...(opts.mediaReadFile ? { readFile: opts.mediaReadFile } : {}),
  });
  if (media.kind !== "image") {
    const link = /^https?:\/\//i.test(mediaUrl) ? mediaUrl : "";
    const body = [text, link].filter((part) => part.trim()).join("\n\n");
    return await sendMessageInstagram(to, body || "(this attachment type cannot be sent over Instagram)", opts);
  }
  // Instagram's direct-message upload only takes JPEG.
  const jpeg =
    media.contentType === "image/jpeg"
      ? media.buffer
      : (await optimizeImageToJpeg(media.buffer, MAX_PHOTO_BYTES, { contentType: media.contentType, fileName: media.fileName })).buffer;
  const direct = opts.direct ?? instagramDirectFor(opts.cfg, opts.accountId);
  const sent = await paced(account.config.minSendGapMs ?? 1500, opts.abortSignal, async () => {
    await opts.onPlatformSendDispatch?.();
    opts.abortSignal?.throwIfAborted();
    return await direct.sendPhoto(target, jpeg, media.fileName ?? "photo.jpg");
  });
  recordOutbound(account.accountId);
  const photo = toResult(sent.messageId, target, "media");
  if (text.trim()) {
    await sendMessageInstagram(to, text, opts);
  }
  return photo;
}
