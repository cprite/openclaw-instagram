import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstagramIngressLifecycle } from "./instagram-ingress.js";
import { monitorInstagramProvider } from "./monitor.js";
import { setInstagramRuntime } from "./runtime.js";
import { createInstagramRuntimeMock } from "./test-support/runtime-mock.js";
import type { CoreConfig, InstagramChannelConfig } from "./types.js";
import type { InstagramDirect, InstagramMessage, InstagramThread } from "./web/dm.js";

const createIngressMonitorMock = vi.hoisted(() =>
  vi.fn<typeof import("./instagram-ingress.js").createInstagramIngressMonitor>(),
);
const runRealtimeMock = vi.hoisted(() => vi.fn<typeof import("./web/realtime.js").runInstagramRealtime>());

// mock-isolation: policy fixtures enter the real monitor without a socket or durable queue.
vi.mock("./instagram-ingress.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./instagram-ingress.js")>()),
  createInstagramIngressMonitor: createIngressMonitorMock,
}));
vi.mock("./web/realtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./web/realtime.js")>()),
  runInstagramRealtime: runRealtimeMock,
}));

const { readAllowFromStoreMock, upsertPairingRequestMock, dispatchMock } = vi.hoisted(() => ({
  readAllowFromStoreMock: vi.fn(async () => [] as string[]),
  upsertPairingRequestMock: vi.fn(async () => ({ code: "CODE1234", created: true })),
  dispatchMock: vi.fn(),
}));

const OWNER = "123456789012345";
const VIEWER = "900000000000001";
let dir = "";
let previousStateDir: string | undefined;

function message(overrides: Partial<InstagramMessage> = {}): InstagramMessage {
  return {
    id: "mid.1",
    threadId: "1000000000000001",
    timestampMs: Date.now(),
    kind: "text",
    text: "hello",
    attachments: [],
    senderFbid: OWNER,
    senderUsername: "owner.name",
    isFromMe: false,
    ...overrides,
  };
}

function fakeDirect(thread: Partial<InstagramThread> = {}) {
  const direct = {
    session: { viewerFbid: VIEWER, bootstrap: vi.fn(async () => {}) },
    thread: vi.fn(async () => ({
      threadId: "1000000000000001",
      igThreadId: "340282366841710300949128000000000000000",
      isGroup: false,
      folder: "inbox",
      lastActivityMs: 0,
      users: [],
      messages: [],
      ...thread,
    })),
    markSeen: vi.fn(async (..._args: unknown[]) => {}),
    react: vi.fn(async (..._args: unknown[]) => {}),
    sendText: vi.fn(async (..._args: unknown[]) => ({ messageId: "mid.out" })),
    sendPhoto: vi.fn(async (..._args: unknown[]) => ({ messageId: "mid.photo" })),
    messagesSince: vi.fn(async () => []),
  };
  return direct;
}

async function receive(params: {
  message?: InstagramMessage;
  config?: InstagramChannelConfig;
  thread?: Partial<InstagramThread>;
}) {
  const direct = fakeDirect(params.thread);
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  createIngressMonitorMock.mockReturnValue({
    accept: async () => {},
    start: vi.fn(),
    stop: async () => {},
  } as never);
  runRealtimeMock.mockImplementation(
    async (_direct, _handlers, signal) =>
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
  );
  const cfg: CoreConfig = { channels: { instagram: { catchUpMinutes: 0, ...params.config } } };
  const monitor = await monitorInstagramProvider({
    config: cfg,
    runtime: runtime as never,
    direct: direct as unknown as InstagramDirect,
  });
  try {
    const dispatch = createIngressMonitorMock.mock.lastCall?.[0].dispatch;
    if (!dispatch) {
      throw new Error("Expected Instagram ingress dispatch");
    }
    const lifecycle = { abortSignal: new AbortController().signal } as unknown as InstagramIngressLifecycle;
    const result = await dispatch(params.message ?? message(), lifecycle);
    await new Promise((resolve) => setTimeout(resolve, 350));
    return { result, direct, runtime, logs: runtime.log.mock.calls.map((call) => String(call[0])) };
  } finally {
    await monitor.stop();
  }
}

describe("instagram inbound behavior", () => {
  afterAll(() => {
    vi.doUnmock("./instagram-ingress.js");
    vi.doUnmock("./web/realtime.js");
    vi.resetModules();
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-monitor-"));
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = dir;
    mkdirSync(path.join(dir, "credentials", "instagram"), { recursive: true });
    writeFileSync(path.join(dir, "credentials", "instagram", "cookies.json"), "[]");
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
    upsertPairingRequestMock.mockReset().mockResolvedValue({ code: "CODE1234", created: true });
    dispatchMock.mockReset().mockResolvedValue(undefined);
    setInstagramRuntime(
      createInstagramRuntimeMock({
        pairing: { readAllowFromStore: readAllowFromStoreMock, upsertPairingRequest: upsertPairingRequestMock },
        commands: { shouldHandleTextCommands: vi.fn(() => false) },
        text: { hasControlCommand: vi.fn(() => false) },
        inbound: { dispatch: dispatchMock },
      }),
    );
  });

  afterEach(() => {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("stays silent towards a sender who is not on the access list", async () => {
    const { result, direct, logs } = await receive({ config: { allowFrom: ["555"] } });
    expect(result).toEqual({ kind: "completed" });
    expect(direct.markSeen).not.toHaveBeenCalled();
    expect(direct.react).not.toHaveBeenCalled();
    expect(direct.sendText).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain(`add "${OWNER}" to channels.instagram.allowFrom`);
  });

  it("answers nobody by default: the default policy is an empty access list", async () => {
    const { direct } = await receive({});
    expect(direct.sendText).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("does not match a username unless name matching is switched on", async () => {
    const { direct } = await receive({ config: { allowFrom: ["owner.name"] } });
    expect(direct.markSeen).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("ignores its own messages, group chats and message requests", async () => {
    const allowed = { allowFrom: [OWNER] };
    const own = await receive({ config: allowed, message: message({ isFromMe: true }) });
    const echoed = await receive({ config: allowed, message: message({ senderFbid: VIEWER }) });
    const group = await receive({ config: allowed, thread: { isGroup: true } });
    const request = await receive({ config: allowed, thread: { folder: "pending" } });
    for (const run of [own, echoed, group, request]) {
      expect(run.result).toEqual({ kind: "completed" });
      expect(run.direct.markSeen).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
    }
    expect(group.logs.join("\n")).toContain("group chats are not supported");
    expect(request.logs.join("\n")).toContain("respondToRequests=false");
  });

  it("sends a pairing code to an unknown sender when the policy is pairing", async () => {
    const { direct } = await receive({ config: { dmPolicy: "pairing" } });
    expect(upsertPairingRequestMock).toHaveBeenCalledTimes(1);
    expect(direct.sendText).toHaveBeenCalledTimes(1);
    const text = String(direct.sendText.mock.calls[0]?.[1]);
    expect(text).toContain(`Your Instagram id: ${OWNER}`);
    expect(text).toContain("CODE1234");
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("marks an allowed sender's message as seen, shows progress and hands it to the agent", async () => {
    const { direct } = await receive({ config: { allowFrom: [OWNER] } });
    expect(direct.markSeen).toHaveBeenCalledWith("340282366841710300949128000000000000000", "mid.1");
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const call = dispatchMock.mock.calls[0]?.[0] as { ctxPayload: Record<string, unknown>; channel: string };
    expect(call.channel).toBe("instagram");
    const reactions = direct.react.mock.calls.map((entry) => ({ emoji: entry[2], remove: entry[3] === true }));
    expect(reactions[0]).toEqual({ emoji: "💭", remove: false });
    expect(reactions.at(-1)).toEqual({ emoji: "💭", remove: true });
  });

  it("honours markSeen and statusReactions switched off", async () => {
    const { direct } = await receive({ config: { allowFrom: [OWNER], markSeen: false, statusReactions: false } });
    expect(direct.markSeen).not.toHaveBeenCalled();
    expect(direct.react).not.toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("shows tool and web progress, and leaves a warning after a failed turn", async () => {
    dispatchMock.mockImplementation(async (params: {
      replyOptions: { onToolStart?: (payload: { name: string }) => void };
      delivery: { deliver: (payload: { text: string; isError?: boolean }) => Promise<void> };
    }) => {
      params.replyOptions.onToolStart?.({ name: "web_search" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await params.delivery.deliver({ text: "Something went wrong", isError: true });
    });
    const { direct } = await receive({ config: { allowFrom: [OWNER] } });
    const emojis = direct.react.mock.calls.map((entry) => entry[2]);
    expect(emojis).toContain("🌐");
    expect(emojis.at(-1)).toBe("⚠️");
    expect(direct.react.mock.calls.every((entry) => entry[3] !== true)).toBe(true);
    expect(direct.sendText).toHaveBeenCalledTimes(1);
  });
});
