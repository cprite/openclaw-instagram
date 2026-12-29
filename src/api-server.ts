import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { CHANNEL_ID, type InstagramToolsConfig } from "./types.js";
import { parseCookieExport } from "./web/session.js";

/**
 * Instagram tools for the agent come from Open Instagram API (https://github.com/cprite/open-instagram-api): an
 * MCP server in front of a small local HTTP API. This module runs that HTTP API as a child of the Gateway and
 * hands it the login over a pipe, so the cookies never sit in a second file. The MCP entry in the config only
 * knows the address of the local API; the API's own token is a file inside `instagramToolsHome()`.
 */
export const DEFAULT_TOOLS_PORT = 8791;
export const TOOLS_PACKAGE = "open-instagram-api";

/** Tools that only look things up. Chats are left out: one sender could ask about another sender's messages. */
export const READ_ONLY_TOOLS = [
  "search",
  "get_profile",
  "get_user_media",
  "get_followers",
  "get_friendship",
  "get_post",
  "get_comments",
  "get_feed",
  "get_hashtag",
  "get_notifications",
  "get_my_account",
] as const;

export function instagramToolsHome(): string {
  return path.join(resolveStateDir(), CHANNEL_ID, "tools");
}

/** How to start Open Instagram API: the configured program, else `uvx`, else an installed `open-instagram-api`. */
export function resolveToolsCommand(config: InstagramToolsConfig | undefined): { command: string; args: string[] } | null {
  const configured = config?.command?.trim();
  if (configured) {
    return { command: configured, args: [] };
  }
  for (const candidate of [
    { command: "uvx", args: [TOOLS_PACKAGE], probe: ["--version"] },
    { command: TOOLS_PACKAGE, args: [] as string[], probe: ["check-cookies", "--help"] },
  ]) {
    const probe = spawnSync(candidate.command, candidate.probe, { stdio: "ignore", timeout: 15_000 });
    if (!probe.error) {
      return { command: candidate.command, args: candidate.args };
    }
  }
  return null;
}

/** The `mcp.servers.instagram` entry that points the agent's tools at the API this plugin runs. */
export function buildInstagramMcpServer(params: {
  launcher: { command: string; args: string[] };
  port: number;
  mode: "read" | "all";
}): Record<string, unknown> {
  return {
    command: params.launcher.command,
    args: [...params.launcher.args, "mcp"],
    env: {
      IGDM_HOME: instagramToolsHome(),
      IGDM_API: `http://127.0.0.1:${params.port}`,
      // The Gateway owns the API process. Without the login the MCP server could not start a working one anyway.
      IGDM_AUTOSTART: "0",
    },
    ...(params.mode === "read" ? { toolFilter: { include: [...READ_ONLY_TOOLS] } } : {}),
  };
}

/** Cookie text in any accepted format → the single JSON line Open Instagram API reads from stdin. */
export function cookiesForToolsServer(cookieText: string): string {
  return JSON.stringify(parseCookieExport(cookieText));
}

type Logger = { info?: (message: string) => void; warn?: (message: string) => void };

const RESTART_MIN_MS = 3_000;
const RESTART_MAX_MS = 120_000;
/** A run this long counts as healthy, so the next failure starts again from the short delay. */
const HEALTHY_AFTER_MS = 60_000;

export function startInstagramToolsServer(params: {
  cookies: string;
  config: InstagramToolsConfig | undefined;
  log?: Logger;
  spawnImpl?: typeof spawn;
  launcher?: { command: string; args: string[] } | null;
}): { stop: () => Promise<void> } {
  const launcher = params.launcher !== undefined ? params.launcher : resolveToolsCommand(params.config);
  if (!launcher) {
    params.log?.warn?.(
      `instagram tools: neither "uvx" nor "${TOOLS_PACKAGE}" was found, so the agent's Instagram tools are off. Install uv (https://docs.astral.sh/uv/) or set channels.instagram.tools.command.`,
    );
    return { stop: async () => {} };
  }
  const spawnImpl = params.spawnImpl ?? spawn;
  const port = params.config?.port ?? DEFAULT_TOOLS_PORT;
  const line = `${cookiesForToolsServer(params.cookies)}\n`;
  let child: ChildProcess | null = null;
  let stopped = false;
  let delay = RESTART_MIN_MS;
  let timer: NodeJS.Timeout | null = null;

  const run = () => {
    if (stopped) {
      return;
    }
    const startedAt = Date.now();
    const current = spawnImpl(launcher.command, [...launcher.args, "serve"], {
      env: {
        ...process.env,
        IGDM_HOME: instagramToolsHome(),
        IGDM_PORT: String(port),
        IGDM_COOKIES_STDIN: "1",
      },
      stdio: ["pipe", "ignore", "pipe"],
    });
    child = current;
    let lastError = "";
    current.stderr?.on("data", (chunk: Buffer) => {
      lastError = `${lastError}${chunk.toString("utf8")}`.slice(-600);
    });
    current.once("error", (error) => {
      lastError = String(error);
    });
    current.stdin?.on("error", () => {});
    // The pipe stays open: the API exits by itself when it closes, so it cannot outlive the Gateway.
    current.stdin?.write(line);
    params.log?.info?.(`instagram tools: local API started on 127.0.0.1:${port} (pid ${current.pid ?? "?"})`);
    current.once("close", (code) => {
      if (child === current) {
        child = null;
      }
      if (stopped) {
        return;
      }
      if (Date.now() - startedAt >= HEALTHY_AFTER_MS) {
        delay = RESTART_MIN_MS;
      }
      const reason = lastError.trim().split("\n").at(-1) ?? "";
      params.log?.warn?.(
        `instagram tools: local API stopped (exit ${code ?? "?"})${reason ? `: ${reason}` : ""}; next start in ${Math.round(delay / 1000)} s`,
      );
      timer = setTimeout(run, delay);
      delay = Math.min(delay * 2, RESTART_MAX_MS);
    });
  };
  run();

  return {
    stop: async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      const current = child;
      if (!current) {
        return;
      }
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          current.kill("SIGKILL");
          resolve();
        }, 5_000);
        current.once("close", () => {
          clearTimeout(force);
          resolve();
        });
        current.stdin?.end();
        current.kill("SIGTERM");
      });
    },
  };
}
