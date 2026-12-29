import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { createPersistentDedupe } from "openclaw/plugin-sdk/persistent-dedupe";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { getInstagramRuntime } from "./runtime.js";
import type { InstagramMessage } from "./web/dm.js";

const PAYLOAD_VERSION = 1;

type InstagramIngressPayload = { version: 1; receivedAt: number; message: InstagramMessage };
type InstagramIngressBody = Omit<InstagramIngressPayload, "version">;
type InstagramIngressRaw = { body: InstagramIngressBody };

export type InstagramIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;
export type InstagramIngressDispatchResult = ChannelIngressMonitorDeliveryResult;

const InstagramIngressPayloadError = createChannelIngressError("InstagramIngressPayloadError");

function decodePayload(payload: unknown, claimedId: string): { version: unknown; body: InstagramIngressBody } {
  const value = payload as Partial<InstagramIngressPayload> | null;
  const message = value?.message;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.receivedAt) || !message?.id || !message.threadId) {
    throw new InstagramIngressPayloadError(`Instagram ingress row ${claimedId} has invalid metadata.`);
  }
  return { version: value.version, body: { receivedAt: value.receivedAt as number, message } };
}

export type InstagramIngressMonitor = {
  accept: (message: InstagramMessage) => Promise<void>;
  start: () => void;
  pause: () => Promise<void>;
  stop: () => Promise<void>;
  waitForIdle: () => Promise<void>;
};

type InstagramIngressOptions = {
  accountId: string;
  dispatch: (
    message: InstagramMessage,
    lifecycle: InstagramIngressLifecycle,
  ) => Promise<InstagramIngressDispatchResult | void>;
  runtime: Pick<RuntimeEnv, "error" | "log">;
};

type InstagramIngressQueue = ReturnType<
  ReturnType<typeof getInstagramRuntime>["state"]["openChannelIngressQueue"]
>;

const DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Used when OpenClaw does not hand this plugin its durable ingress queue (the queue is reserved for trusted
 * installs). Each message id is recorded in the plugin's persisted dedupe store before dispatch, so a catch-up
 * poll or a restart never answers the same message twice, and messages of one chat run in order. What is lost
 * compared with the durable queue: a message being handled at the moment of a crash is not retried.
 */
export function createSimpleInstagramIngressMonitor(
  options: InstagramIngressOptions & {
    dedupe?: { checkAndRecord: (key: string, options?: { namespace?: string }) => Promise<boolean> };
  },
): InstagramIngressMonitor {
  const dedupe =
    options.dedupe ??
    createPersistentDedupe({
      pluginId: "instagram",
      namespacePrefix: "inbound",
      ttlMs: DEDUPE_TTL_MS,
      memoryMaxSize: 2_000,
      stateMaxEntries: 5_000,
    });
  const lanes = new Map<string, Promise<void>>();
  const stopController = new AbortController();
  const lifecycle = {
    abortSignal: stopController.signal,
    onAdopted: async () => {},
    onDeferred: () => {},
    onAbandoned: async () => {},
  } as unknown as InstagramIngressLifecycle;
  return {
    accept: async (message) => {
      if (stopController.signal.aborted) {
        throw new Error("Instagram ingress is stopped.");
      }
      if (!(await dedupe.checkAndRecord(`instagram:${message.id}`, { namespace: options.accountId }))) {
        return;
      }
      const lane = message.threadId;
      const next = (lanes.get(lane) ?? Promise.resolve())
        .then(async () => {
          if (!stopController.signal.aborted) {
            await options.dispatch(message, lifecycle);
          }
        })
        .catch((error: unknown) =>
          options.runtime.error?.(`instagram: handling message ${message.id} failed: ${String(error)}`),
        )
        .finally(() => {
          if (lanes.get(lane) === next) {
            lanes.delete(lane);
          }
        });
      lanes.set(lane, next);
    },
    start: () => undefined,
    pause: async () => undefined,
    stop: async () => {
      stopController.abort(new Error("Instagram ingress is stopped."));
      await Promise.allSettled([...lanes.values()]);
    },
    waitForIdle: async () => {
      await Promise.allSettled([...lanes.values()]);
    },
  };
}

export function createInstagramIngressMonitor(options: InstagramIngressOptions): InstagramIngressMonitor {
  let queue: InstagramIngressQueue;
  try {
    queue = getInstagramRuntime().state.openChannelIngressQueue<InstagramIngressPayload>({
      accountId: options.accountId,
    }) as InstagramIngressQueue;
  } catch (error) {
    options.runtime.log?.(
      `instagram: durable ingress queue not available (${String(error).slice(0, 120)}); using the plugin's own dedupe store`,
    );
    return createSimpleInstagramIngressMonitor(options);
  }
  const monitor = createChannelIngressMonitor<InstagramIngressRaw, InstagramIngressBody, InstagramIngressPayload>({
    queue: () => queue as never,
    inspect: (raw) => ({
      eventId: `instagram:${raw.body.message.id}`,
      laneKey: `direct:${raw.body.message.threadId}`,
    }),
    payload: {
      version: PAYLOAD_VERSION,
      serialize: (raw) => raw.body,
      deserialize: (body) => ({ body }),
      encode: ({ body }) => ({ version: PAYLOAD_VERSION, ...body }),
      decode: (payload, { claim }) => decodePayload(payload, claim.id),
      createClaimError: (_kind, claim) =>
        new InstagramIngressPayloadError(`Instagram ingress row ${claim.id} has invalid metadata.`),
    },
    deliver: (raw, lifecycle) => options.dispatch(raw.body.message, lifecycle),
    pollIntervalMs: 1_000,
    retention: { completedMaxEntries: 2_000, failedMaxEntries: 1_000 },
    drain: {
      resolveNonRetryableFailure: (error) =>
        error instanceof InstagramIngressPayloadError ? { reason: "invalid-event", message: error.message } : null,
      onLog: (message) => options.runtime.log?.(`instagram ${message}`),
    },
    createStoppedError: () => new Error("Instagram ingress is stopped."),
    onError: (error) => options.runtime.error?.(`instagram ingress drain failed: ${String(error)}`),
  });
  return {
    accept: async (message: InstagramMessage): Promise<void> => {
      if (monitor.isStopped()) {
        throw new Error("Instagram ingress is stopped.");
      }
      const receivedAt = Date.now();
      await monitor.admit({ body: { receivedAt, message } }, { receivedAt });
    },
    start: monitor.start,
    pause: monitor.pause,
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
