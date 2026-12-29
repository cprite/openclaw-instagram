import { createStatusReactionController } from "openclaw/plugin-sdk/channel-feedback";
import type { InstagramDirect } from "./web/dm.js";

/** What each reaction on the sender's message means while the agent works on it. */
export const INSTAGRAM_STATUS_EMOJIS = {
  queued: "👀",
  thinking: "💭",
  tool: "⚙️",
  coding: "⚙️",
  web: "🌐",
  deploy: "⚙️",
  build: "⚙️",
  concierge: "⚙️",
  done: "✅",
  error: "⚠️",
  // A long turn keeps the reaction of what it is doing; the "still working" timers are switched off below.
  stallSoft: "💭",
  stallHard: "💭",
  compacting: "✂️",
} as const;

const PROHIBITED_EMOJI = "🚫";
/** Longest delay a timer accepts (about 24 days): no turn lasts that long, so the stall marks never show. */
const NO_STALL_MS = 2_147_483_647;

/**
 * Shows the agent's progress as a reaction on the incoming message. Every change is a write on the Instagram
 * account, so changes are coalesced: only the newest wanted reaction is sent, never a backlog of old ones.
 */
export function createInstagramStatusReactions(params: {
  direct: InstagramDirect;
  threadId: string;
  messageId: string;
  enabled: boolean;
  onError?: (error: unknown) => void;
  /** Called after Instagram accepted a reaction change (null = reaction removed). */
  onShown?: (emoji: string | null) => void;
}) {
  const { direct, threadId, messageId } = params;
  let wanted: string | null = null;
  let shown: string | null = null;
  let pump: Promise<void> | null = null;

  const run = async () => {
    while (wanted !== shown) {
      const next = wanted;
      try {
        if (next === null) {
          if (shown !== null) {
            await direct.react(threadId, messageId, shown, true);
          }
        } else {
          await direct.react(threadId, messageId, next);
        }
        params.onShown?.(next);
      } catch (error) {
        params.onError?.(error);
      }
      shown = next;
    }
    pump = null;
  };
  const show = (emoji: string | null) => {
    if (!params.enabled) {
      return;
    }
    wanted = emoji;
    pump ??= run();
  };

  const controller = createStatusReactionController({
    enabled: params.enabled,
    adapter: {
      // Instagram holds one reaction per account on a message, so setting a new one swaps it in place. There is
      // no removeReaction here on purpose: the controller would otherwise take the old mark off first.
      setReaction: async (emoji) => show(emoji),
      clearReaction: async () => show(null),
    },
    initialEmoji: INSTAGRAM_STATUS_EMOJIS.queued,
    emojis: INSTAGRAM_STATUS_EMOJIS,
    // Short tasks should still show each step, so states are held back only briefly before they are sent.
    timing: { debounceMs: 150, stallSoftMs: NO_STALL_MS, stallHardMs: NO_STALL_MS },
    onError: params.onError,
  });

  return {
    controller,
    /** An action was refused by policy or needs an approval nobody can give in this chat. */
    prohibited: () => {
      controller.cancelPending();
      show(PROHIBITED_EMOJI);
    },
    isProhibited: () => wanted === PROHIBITED_EMOJI,
  };
}
