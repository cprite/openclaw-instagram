import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InstagramSessionExpiredError,
  InstagramWebSession,
  offlineThreadingId,
  parseCookieExport,
} from "./session.js";

const INBOX_HTML =
  '<html>["DTSGInitialData",[],{"token":"DTSG-token"}] ["LSD",[],{"token":"LSD-token"}] "actorID":"17841400000000000" "server_revision":1031 "haste_session":"20000.HYP" "hsi":"75" "__spin_t":1798379200 "__spin_b":"trunk"</html>';

const directories: string[] = [];

function sessionWith(fetchImpl: typeof fetch) {
  const dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-"));
  directories.push(dir);
  const cookiesFile = path.join(dir, "cookies.json");
  writeFileSync(
    cookiesFile,
    JSON.stringify([
      { name: "sessionid", value: "sid-1", domain: ".instagram.com" },
      { name: "csrftoken", value: "csrf-1", domain: ".instagram.com" },
      { name: "other", value: "x", domain: ".example.com" },
    ]),
  );
  const stateFile = path.join(dir, "session.json");
  return { stateFile, session: new InstagramWebSession({ cookiesFile, stateFile, fetchImpl, sleep: async () => {} }) };
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("instagram web session", () => {
  it("parses JSON and cookies.txt exports and keeps only instagram.com cookies", () => {
    expect(parseCookieExport('[{"name":"sessionid","value":"a","domain":".instagram.com"},{"name":"z","value":"b","domain":".x.com"}]')).toEqual({
      sessionid: "a",
    });
    const netscape = "# Netscape HTTP Cookie File\n#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tabc\n.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tdef\n";
    expect(parseCookieExport(netscape)).toEqual({ sessionid: "abc", csrftoken: "def" });
  });

  it("builds offline threading ids from the timestamp", () => {
    const id = BigInt(offlineThreadingId(1798379200996));
    expect(id >> 22n).toBe(1798379200996n);
  });

  it("signs a GraphQL call with page tokens and stores rotated cookies", async () => {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? ""), headers: init?.headers as Record<string, string> });
      if (url.endsWith("/direct/inbox/")) {
        return new Response(INBOX_HTML, { status: 200, headers: { "set-cookie": "csrftoken=csrf-2; Path=/" } });
      }
      return new Response('for (;;);{"data":{"ok":true}}', { status: 200 });
    }) as typeof fetch;
    const { session, stateFile } = sessionWith(fetchImpl);
    await expect(session.graphql("IGDThreadDetailQuery", { thread_fbid: "1" })).resolves.toEqual({ ok: true });
    const call = calls[1];
    const body = new URLSearchParams(call?.body);
    expect(call?.url).toBe("https://www.instagram.com/api/graphql");
    expect(body.get("fb_dtsg")).toBe("DTSG-token");
    expect(body.get("av")).toBe("17841400000000000");
    expect(body.get("doc_id")).toMatch(/^\d+$/);
    expect(body.get("variables")).toBe('{"thread_fbid":"1"}');
    expect(call?.headers["X-CSRFToken"]).toBe("csrf-2");
    expect(call?.headers.Cookie).toContain("sessionid=sid-1");
    expect(call?.headers.Cookie).not.toContain("other=");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state.cookies.csrftoken).toBe("csrf-2");
    // The login cookie never goes into the state file, only a fingerprint of it.
    expect(JSON.stringify(state)).not.toContain("sid-1");
    expect(state.sessionKey).toMatch(/^[0-9a-f]{16}$/);
  });

  it("takes cookies from text, keeps rotated values for the same login and drops them for a new one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-"));
    directories.push(dir);
    // The state folder does not exist yet: nothing else creates it once the cookies live in secret storage.
    const stateFile = path.join(dir, "credentials", "instagram", "session.json");
    const fetchImpl = (async () =>
      new Response(INBOX_HTML, { status: 200, headers: { "set-cookie": "csrftoken=csrf-2; Path=/" } })) as typeof fetch;
    const first = new InstagramWebSession({
      cookies: '{"sessionid":"sid-1","csrftoken":"csrf-1"}',
      stateFile,
      fetchImpl,
      sleep: async () => {},
    });
    await first.bootstrap();
    const same = new InstagramWebSession({ cookies: '{"sessionid":"sid-1","csrftoken":"csrf-1"}', stateFile });
    expect(same.cookieHeader()).toContain("csrftoken=csrf-2");
    const other = new InstagramWebSession({ cookies: '{"sessionid":"sid-9","csrftoken":"csrf-9"}', stateFile });
    expect(other.cookieHeader()).toContain("csrftoken=csrf-9");
    expect(() => new InstagramWebSession({ cookies: '{"csrftoken":"x"}', stateFile })).toThrow(/sessionid/);
  });

  it("reloads page tokens once when Instagram says they are stale", async () => {
    let graphqlCalls = 0;
    let pageLoads = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/direct/inbox/")) {
        pageLoads += 1;
        return new Response(INBOX_HTML, { status: 200 });
      }
      graphqlCalls += 1;
      return new Response(graphqlCalls === 1 ? '{"error":1357004,"errorSummary":"stale"}' : '{"data":{"n":2}}', { status: 200 });
    }) as typeof fetch;
    const { session } = sessionWith(fetchImpl);
    await expect(session.graphql("IGDThreadDetailQuery", {})).resolves.toEqual({ n: 2 });
    expect([pageLoads, graphqlCalls]).toEqual([2, 2]);
  });

  it("reports a logged-out session", async () => {
    const fetchImpl = (async () => new Response("", { status: 302, headers: { location: "/accounts/login/" } })) as typeof fetch;
    const { session } = sessionWith(fetchImpl);
    await expect(session.bootstrap()).rejects.toBeInstanceOf(InstagramSessionExpiredError);
  });

  it("removes the login cookie from a state file written by an older version as soon as it starts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "openclaw-instagram-"));
    directories.push(dir);
    const stateFile = path.join(dir, "session.json");
    writeFileSync(
      stateFile,
      JSON.stringify({ deviceId: "d-1", cookies: { sessionid: "sid-1", csrftoken: "csrf-7" } }),
    );
    const session = new InstagramWebSession({ cookies: '{"sessionid":"sid-1","csrftoken":"csrf-1"}', stateFile });
    expect(session.cookieHeader()).toContain("csrftoken=csrf-7");
    const state = readFileSync(stateFile, "utf8");
    expect(state).not.toContain("sid-1");
    expect(JSON.parse(state)).toMatchObject({ deviceId: "d-1", cookies: { csrftoken: "csrf-7" } });
  });
});
