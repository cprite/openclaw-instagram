import { createChannelIngressResolver } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { vi } from "vitest";

type ChannelOverrides = {
  pairing: Record<string, unknown>;
  commands: Record<string, unknown>;
  text: Record<string, unknown>;
  inbound: Record<string, unknown>;
};

/** The part of the OpenClaw plugin runtime this channel touches, with the real access-policy resolver. */
export function createInstagramRuntimeMock(channel: ChannelOverrides): PluginRuntime {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    config: { current: vi.fn(() => ({})) },
    logging: { shouldLogVerbose: vi.fn(() => false), getChildLogger: vi.fn(() => logger) },
    state: {
      openChannelIngressQueue: vi.fn(() => {
        throw new Error("not available in tests");
      }),
    },
    channel: {
      pairing: channel.pairing,
      commands: channel.commands,
      text: channel.text,
      activity: { record: vi.fn(), get: vi.fn(() => ({ inboundAt: null, outboundAt: null })) },
      inbound: {
        ingress: { createResolver: createChannelIngressResolver },
        buildContext: vi.fn((input: Record<string, unknown>) => input),
        ...channel.inbound,
      },
    },
  } as unknown as PluginRuntime;
}
