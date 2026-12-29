import { describe, expect, it, vi } from "vitest";
import { createInstagramStatusReactions } from "./status-reactions.js";
import type { InstagramDirect } from "./web/dm.js";

type Call = { emoji: string; remove: boolean };

function fakeDirect(options: { delayMs?: number; failOn?: string } = {}) {
  const calls: Call[] = [];
  const direct = {
    react: async (_threadId: string, _messageId: string, emoji: string, remove = false) => {
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.failOn === emoji) {
        throw new Error("react failed");
      }
      calls.push({ emoji, remove });
    },
  } as unknown as InstagramDirect;
  return { direct, calls };
}

const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));

function reactions(direct: InstagramDirect, enabled = true, onError?: (error: unknown) => void) {
  return createInstagramStatusReactions({ direct, threadId: "t1", messageId: "m1", enabled, onError });
}

describe("instagram status reactions", () => {
  it("replaces one reaction with the next without removing the old one first", async () => {
    const { direct, calls } = fakeDirect();
    const status = reactions(direct);
    await status.controller.setThinking();
    await settle();
    await status.controller.setTool("web_search");
    await settle();
    expect(calls.map((call) => call.emoji)).toEqual(["💭", "🌐"]);
    expect(calls.every((call) => !call.remove)).toBe(true);
  });

  it("removes the reaction once the answer is out", async () => {
    const { direct, calls } = fakeDirect();
    const status = reactions(direct);
    await status.controller.setThinking();
    await settle();
    await status.controller.clear();
    await settle();
    expect(calls.at(-1)).toEqual({ emoji: "💭", remove: true });
  });

  it("sends only the newest state when Instagram is slower than the agent", async () => {
    const { direct, calls } = fakeDirect({ delayMs: 250 });
    const status = reactions(direct);
    status.prohibited();
    await settle(20);
    // Three more changes arrive while the first call is still in flight.
    await status.controller.setThinking();
    await status.controller.setTool("exec");
    status.prohibited();
    await settle(900);
    expect(calls.map((call) => call.emoji)).toEqual(["🚫"]);
  });

  it("keeps the refused mark and reports it", async () => {
    const { direct, calls } = fakeDirect();
    const status = reactions(direct);
    await status.controller.setThinking();
    await settle();
    status.prohibited();
    await settle();
    expect(status.isProhibited()).toBe(true);
    expect(calls.at(-1)).toEqual({ emoji: "🚫", remove: false });
  });

  it("shows a warning for a failed turn", async () => {
    const { direct, calls } = fakeDirect();
    const status = reactions(direct);
    await status.controller.setError();
    await settle();
    expect(calls.at(-1)).toEqual({ emoji: "⚠️", remove: false });
  });

  it("does nothing when turned off", async () => {
    const { direct, calls } = fakeDirect();
    const status = reactions(direct, false);
    await status.controller.setThinking();
    status.prohibited();
    await settle();
    expect(calls).toEqual([]);
  });

  it("reports a failed reaction and carries on with the next one", async () => {
    const errors: unknown[] = [];
    const { direct, calls } = fakeDirect({ failOn: "💭" });
    const status = reactions(direct, true, (error) => errors.push(error));
    await status.controller.setThinking();
    await settle();
    await status.controller.setTool("exec");
    await settle();
    expect(errors).toHaveLength(1);
    expect(calls.map((call) => call.emoji)).toEqual(["⚙️"]);
  });

  it("keeps the current reaction during a long turn instead of a waiting mark", async () => {
    vi.useFakeTimers();
    try {
      const { direct, calls } = fakeDirect();
      const status = reactions(direct);
      void status.controller.setTool("exec");
      await vi.advanceTimersByTimeAsync(90_000);
      expect(calls).toEqual([{ emoji: "⚙️", remove: false }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
