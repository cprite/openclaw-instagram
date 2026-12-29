import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  READ_ONLY_TOOLS,
  buildInstagramMcpServer,
  cookiesForToolsServer,
  instagramToolsHome,
  startInstagramToolsServer,
} from "./api-server.js";
import { applyInstagramToolsMode, parseInstagramToolsMode } from "./setup-core.js";
import type { CoreConfig } from "./types.js";

const LAUNCHER = { command: "uvx", args: ["open-instagram-api"] };
let dir = "";
let previousStateDir: string | undefined;

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: { written: string[]; write: (text: string) => void; end: () => void; on: () => void };
    stderr: EventEmitter;
    kill: (signal?: string) => void;
    signals: string[];
  };
  child.pid = 4242;
  child.signals = [];
  child.stderr = new EventEmitter();
  child.stdin = { written: [], write: (text) => void child.stdin.written.push(text), end: () => {}, on: () => {} };
  child.kill = (signal) => {
    child.signals.push(String(signal));
    queueMicrotask(() => child.emit("close", 0));
  };
  return child;
}

describe("instagram tools server", () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-tools-"));
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = dir;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("hands the login to the API over stdin and never through arguments or the environment", async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const server = startInstagramToolsServer({
      cookies: JSON.stringify([{ name: "sessionid", value: "SECRET-SID", domain: ".instagram.com" }]),
      config: { enabled: true, port: 9000 },
      launcher: LAUNCHER,
      spawnImpl: spawnImpl as never,
    });
    const [command, args, options] = spawnImpl.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }];
    expect(command).toBe("uvx");
    expect(args).toEqual(["open-instagram-api", "serve"]);
    expect(options.env).toMatchObject({ IGDM_COOKIES_STDIN: "1", IGDM_PORT: "9000", IGDM_HOME: instagramToolsHome() });
    expect(JSON.stringify([args, options.env])).not.toContain("SECRET-SID");
    expect(child.stdin.written).toEqual(['{"sessionid":"SECRET-SID"}\n']);
    await server.stop();
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("starts the API again after it stops, and not at all once the channel is stopped", async () => {
    vi.useFakeTimers();
    const children = [fakeChild(), fakeChild()];
    const spawnImpl = vi.fn(() => children[spawnImpl.mock.calls.length - 1]);
    const warnings: string[] = [];
    const server = startInstagramToolsServer({
      cookies: '{"sessionid":"s"}',
      config: { enabled: true },
      launcher: LAUNCHER,
      spawnImpl: spawnImpl as never,
      log: { warn: (message) => void warnings.push(message) },
    });
    children[0]?.stderr.emit("data", Buffer.from("boom: port in use\n"));
    children[0]?.emit("close", 1);
    expect(warnings[0]).toContain("boom: port in use");
    await vi.advanceTimersByTimeAsync(3_100);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    await server.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  it("says what to install when no launcher exists, and starts nothing", async () => {
    const spawnImpl = vi.fn();
    const warnings: string[] = [];
    const server = startInstagramToolsServer({
      cookies: '{"sessionid":"s"}',
      config: { enabled: true },
      launcher: null,
      spawnImpl: spawnImpl as never,
      log: { warn: (message) => void warnings.push(message) },
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(warnings.join("\n")).toContain("uvx");
    await server.stop();
  });

  it("builds an MCP entry that holds no login and filters to lookups in read mode", () => {
    const read = buildInstagramMcpServer({ launcher: LAUNCHER, port: 8791, mode: "read" });
    expect(read).toMatchObject({
      command: "uvx",
      args: ["open-instagram-api", "mcp"],
      env: { IGDM_API: "http://127.0.0.1:8791", IGDM_AUTOSTART: "0", IGDM_HOME: instagramToolsHome() },
      toolFilter: { include: [...READ_ONLY_TOOLS] },
    });
    expect(READ_ONLY_TOOLS).not.toContain("read_messages");
    expect(READ_ONLY_TOOLS).not.toContain("publish");
    expect(buildInstagramMcpServer({ launcher: LAUNCHER, port: 8791, mode: "all" })).not.toHaveProperty("toolFilter");
    expect(cookiesForToolsServer("# Netscape\n.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tabc\n")).toBe('{"sessionid":"abc"}');
  });

  it("switches the tools on and off in the config without touching other MCP servers", () => {
    const base = { channels: { instagram: { enabled: true } }, mcp: { servers: { other: { command: "x" } } } } as CoreConfig;
    const on = applyInstagramToolsMode(base, "read", LAUNCHER).cfg as CoreConfig & {
      mcp: { servers: Record<string, unknown> };
    };
    expect(on.channels?.instagram?.tools).toEqual({ enabled: true });
    expect(Object.keys(on.mcp.servers).sort()).toEqual(["instagram", "other"]);
    const off = applyInstagramToolsMode(on, "off", LAUNCHER).cfg as typeof on;
    expect(off.channels?.instagram?.tools).toEqual({ enabled: false });
    expect(Object.keys(off.mcp.servers)).toEqual(["other"]);
    const missing = applyInstagramToolsMode(base, "all", null);
    expect(missing.cfg).toBe(base);
    expect(missing.problem).toContain("uvx");
    expect(parseInstagramToolsMode(" READ ")).toBe("read");
    expect(parseInstagramToolsMode("sometimes")).toBeUndefined();
  });
});
