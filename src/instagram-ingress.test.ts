import { describe, expect, it } from "vitest";
import { createSimpleInstagramIngressMonitor } from "./instagram-ingress.js";
import type { InstagramMessage } from "./web/dm.js";

const msg = (id: string, threadId: string): InstagramMessage =>
  ({ id, threadId, timestampMs: Date.now(), kind: "text", text: id, attachments: [], isFromMe: false }) as InstagramMessage;

function memoryDedupe() {
  const seen = new Set<string>();
  return {
    checkAndRecord: async (key: string, options?: { namespace?: string }) => {
      const full = `${options?.namespace}:${key}`;
      if (seen.has(full)) {
        return false;
      }
      seen.add(full);
      return true;
    },
  };
}

describe("instagram ingress without the durable queue", () => {
  it("dispatches a message id once and keeps one chat in order", async () => {
    const order: string[] = [];
    const monitor = createSimpleInstagramIngressMonitor({
      accountId: "default",
      runtime: { log: () => undefined, error: () => undefined },
      dedupe: memoryDedupe(),
      dispatch: async (message) => {
        order.push(`start ${message.id}`);
        await new Promise((resolve) => setTimeout(resolve, message.id === "a" ? 30 : 1));
        order.push(`end ${message.id}`);
      },
    });
    await monitor.accept(msg("a", "111111"));
    await monitor.accept(msg("b", "111111"));
    await monitor.accept(msg("a", "111111")); // the catch-up poll reports it again
    await monitor.waitForIdle();
    expect(order).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("keeps going after a failed dispatch and refuses messages after stop", async () => {
    const handled: string[] = [];
    const errors: string[] = [];
    const monitor = createSimpleInstagramIngressMonitor({
      accountId: "default",
      runtime: { log: () => undefined, error: (...args: unknown[]) => void errors.push(String(args[0])) },
      dedupe: memoryDedupe(),
      dispatch: async (message) => {
        if (message.id === "bad") {
          throw new Error("boom");
        }
        handled.push(message.id);
      },
    });
    await monitor.accept(msg("bad", "222222"));
    await monitor.accept(msg("good", "222222"));
    await monitor.waitForIdle();
    expect(handled).toEqual(["good"]);
    expect(errors).toHaveLength(1);
    await monitor.stop();
    await expect(monitor.accept(msg("late", "222222"))).rejects.toThrow("stopped");
  });
});
