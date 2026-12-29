import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listInstagramAccountIds } from "./accounts.js";
import {
  defaultInstagramCookiesFile,
  describeCookieExportProblem,
  importInstagramCookies,
  instagramSetupAdapter,
} from "./setup-core.js";
import { instagramSetupWizard, resolveInstagramAllowFromEntries } from "./setup-surface.js";
import type { CoreConfig } from "./types.js";
import type { InstagramDirect, InstagramThread } from "./web/dm.js";
import { normalizeInstagramUsername } from "./web/users.js";

const cookie = (name: string, value: string) => ({ name, value, domain: ".instagram.com" });
const FULL_EXPORT = [cookie("sessionid", "sid"), cookie("ds_user_id", "42"), cookie("csrftoken", "csrf")];

let dir = "";
let previousStateDir: string | undefined;

function writeExport(name: string, cookies: unknown): string {
  const file = path.join(dir, name);
  writeFileSync(file, typeof cookies === "string" ? cookies : JSON.stringify(cookies));
  return file;
}

const thread = (users: InstagramThread["users"], folder = "inbox"): InstagramThread => ({
  threadId: "1",
  isGroup: false,
  folder,
  lastActivityMs: 0,
  users,
});

function fakeDirect(inbox: InstagramThread[], requests: InstagramThread[] = []) {
  const calls = { inbox: 0, requests: 0 };
  const direct = {
    inbox: async () => {
      calls.inbox += 1;
      return { threads: inbox, sequenceId: 0 };
    },
    requests: async () => {
      calls.requests += 1;
      return requests;
    },
  } as unknown as InstagramDirect;
  return { direct, calls };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-setup-"));
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = path.join(dir, "state");
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("instagram setup", () => {
  it("explains what is wrong with a cookie export", () => {
    expect(describeCookieExportProblem(path.join(dir, "missing.json"))).toMatch(/^No file at /);
    expect(describeCookieExportProblem(writeExport("anon.json", [cookie("csrftoken", "c")]))).toMatch(/sessionid/);
    expect(describeCookieExportProblem(writeExport("partial.json", [cookie("sessionid", "s")]))).toMatch(/incomplete/);
    expect(describeCookieExportProblem(writeExport("full.json", FULL_EXPORT))).toBeUndefined();
  });

  it("accepts the cookies.txt format and quoted paths", () => {
    const lines = ["sessionid\tsid", "ds_user_id\t42", "csrftoken\tcsrf"].map(
      (pair) => `.instagram.com\tTRUE\t/\tTRUE\t1900000000\t${pair}`,
    );
    const file = writeExport("cookies.txt", `# Netscape HTTP Cookie File\n${lines.join("\n")}\n`);
    expect(describeCookieExportProblem(`"${file}"`)).toBeUndefined();
  });

  it("imports the export into the state directory for the owner only", () => {
    const stored = importInstagramCookies(writeExport("full.json", FULL_EXPORT));
    expect(stored).toBe(defaultInstagramCookiesFile());
    expect(stored.startsWith(path.join(dir, "state"))).toBe(true);
    expect(JSON.parse(readFileSync(stored, "utf8"))).toHaveLength(3);
    expect(statSync(stored).mode & 0o777).toBe(0o600);
  });

  it("flag-driven setup refuses a bad export and stores a good one with the access list", () => {
    const bad = writeExport("anon.json", [cookie("csrftoken", "c")]);
    const validate = (cookiesFile?: string) =>
      instagramSetupAdapter.validateInput?.({ cfg: {}, accountId: "default", input: { cookiesFile } });
    expect(validate(bad)).toMatch(/sessionid/);
    expect(validate()).toMatch(/--cookies-file/);

    const good = writeExport("full.json", FULL_EXPORT);
    expect(validate(good)).toBeNull();
    const cfg = instagramSetupAdapter.applyAccountConfig({
      cfg: {},
      accountId: "default",
      input: { cookiesFile: good, allowFrom: [" 123456789012345 "] },
    }) as CoreConfig;
    expect(cfg.channels?.instagram).toMatchObject({
      enabled: true,
      dmPolicy: "allowlist",
      allowFrom: ["123456789012345"],
    });
    expect(listInstagramAccountIds(cfg)).toEqual(["default"]);
    expect(validate()).toBeNull();
  });

  it("reports the channel as unconfigured until a login is stored", async () => {
    const status = async (params: { cfg: CoreConfig }) => ({
      configured: await instagramSetupWizard.status.resolveConfigured({ cfg: params.cfg, accountId: "default" }),
    });
    const cfg: CoreConfig = { channels: { instagram: {} } };
    expect(await status({ cfg })).toMatchObject({ configured: false });
    importInstagramCookies(writeExport("full.json", FULL_EXPORT));
    expect(await status({ cfg })).toMatchObject({ configured: true });
  });

  it("normalizes usernames from handles and profile links", () => {
    expect(normalizeInstagramUsername("@Some.Name")).toBe("some.name");
    expect(normalizeInstagramUsername("https://www.instagram.com/some_name/?hl=en")).toBe("some_name");
    expect(normalizeInstagramUsername("not a name")).toBeNull();
  });

  it("keeps numeric ids without asking Instagram", async () => {
    const { direct, calls } = fakeDirect([]);
    const resolved = await resolveInstagramAllowFromEntries({
      cfg: {},
      entries: ["123456789012345", "instagram:222"],
      direct,
    });
    expect(resolved.map((entry) => entry.id)).toEqual(["123456789012345", "222"]);
    expect(calls).toEqual({ inbox: 0, requests: 0 });
  });

  it("turns usernames into messaging ids from the inbox and from message requests", async () => {
    const { direct } = fakeDirect(
      [thread([{ username: "Alice", fbid: "1001" }]), thread([{ username: "nofbid" }])],
      [thread([{ username: "bob.b", fbid: "1002" }], "pending")],
    );
    const resolved = await resolveInstagramAllowFromEntries({
      cfg: {},
      entries: ["@alice", "https://instagram.com/bob.b", "stranger", "nofbid", "555"],
      direct,
    });
    expect(resolved).toEqual([
      { input: "@alice", resolved: true, id: "1001" },
      { input: "https://instagram.com/bob.b", resolved: true, id: "1002" },
      { input: "stranger", resolved: false, id: null },
      { input: "nofbid", resolved: false, id: null },
      { input: "555", resolved: true, id: "555" },
    ]);
  });
});
