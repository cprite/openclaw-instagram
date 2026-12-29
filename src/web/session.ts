import { randomInt, randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const APP_ID = "936619743392459";
const ASBD_ID = "359341";
const WEB_UA =
  "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ORIGIN = "https://www.instagram.com";
const TOKEN_TTL_MS = 30 * 60_000;
const WRITE_MIN_INTERVAL_MS = 2_500;
const RELOAD_ERROR_CODES = new Set([1357001, 1357004, 1357054, 1357055]);

const DEFAULT_DOC_IDS: Record<string, string> = {
  PolarisDirectInboxQuery: "28881837051457834",
  PolarisDirectMessageRequestQuery: "30071460809109024",
  IGDThreadDetailQuery: "40139187875726817",
  IGDirectTextSendMutation: "28737274835943013",
  IGDirectMediaSendMutation: "28887524104237595",
  IGDirectReactionSendMutation: "28788023287533800",
  useIGDMarkThreadAsReadMutation: "27399783383056109",
};

export class InstagramWebError extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "InstagramWebError";
  }
}

export class InstagramSessionExpiredError extends InstagramWebError {
  constructor(detail?: unknown) {
    super("Instagram session is not logged in. Export fresh instagram.com cookies.", detail);
    this.name = "InstagramSessionExpiredError";
  }
}

type PageTokens = {
  fbDtsg: string;
  fbDtsgFull?: string;
  lsd: string;
  actorId: string;
  rev: string;
  hs?: string;
  hsi?: string;
  spinT?: string;
  spinB: string;
};

type PersistedState = {
  deviceId: string;
  viewerFbid?: string;
  /** Cookie values Instagram changed since the export, without the login cookie itself. */
  cookies?: Record<string, string>;
  /** Fingerprint of the login the rotated cookies belong to; they are dropped when the export changes. */
  sessionKey?: string;
  docIds?: Record<string, string>;
};

/** The login cookie stays where the operator put it (secret storage or the export file), never in the state file. */
const LOGIN_COOKIE = "sessionid";

function sessionFingerprint(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

export type InstagramSessionOptions = {
  /** Cookie export text (any supported format). Takes precedence over `cookiesFile`. */
  cookies?: string;
  cookiesFile?: string;
  stateFile: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export function parseCookieExport(text: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) && !Array.isArray((parsed as { cookies?: unknown }).cookies)) {
      // The compact form this plugin stores: { name: value }.
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") {
          cookies[name] = value;
        }
      }
      return cookies;
    }
    const list = Array.isArray(parsed) ? parsed : ((parsed as { cookies?: unknown[] }).cookies ?? []);
    for (const entry of list as Array<{ name?: string; value?: string; domain?: string }>) {
      if (entry?.name && typeof entry.value === "string" && (entry.domain ?? "instagram.com").includes("instagram.com")) {
        cookies[entry.name] = entry.value;
      }
    }
    return cookies;
  }
  for (const line of trimmed.split("\n")) {
    const fields = line.replace(/^#HttpOnly_/, "").split("\t");
    if (fields.length >= 7 && !line.startsWith("# ") && fields[0]?.includes("instagram.com")) {
      cookies[fields[5] as string] = (fields[6] as string).trim();
    }
  }
  return cookies;
}

export function offlineThreadingId(now = Date.now()): string {
  return ((BigInt(now) << 22n) | BigInt(randomInt(0, 1 << 22))).toString();
}

function jazoest(token: string): string {
  let sum = 0;
  for (const char of token) {
    sum += char.codePointAt(0) ?? 0;
  }
  return `2${sum}`;
}

export class InstagramWebSession {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private cookies: Record<string, string>;
  private state: PersistedState;
  private tokens: PageTokens | undefined;
  private tokensAt = 0;
  private lastWriteAt = 0;
  private writeChain: Promise<unknown> = Promise.resolve();
  private html = "";

  constructor(private readonly options: InstagramSessionOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.state = existsSync(options.stateFile)
      ? (JSON.parse(readFileSync(options.stateFile, "utf8")) as PersistedState)
      : { deviceId: randomUUID() };
    const source = options.cookies ?? (options.cookiesFile ? readFileSync(options.cookiesFile, "utf8") : "");
    const exported = parseCookieExport(source);
    if (!exported[LOGIN_COOKIE]) {
      throw new InstagramWebError(
        options.cookies !== undefined || !options.cookiesFile
          ? 'No instagram.com "sessionid" cookie in the stored Instagram login.'
          : `No instagram.com "sessionid" cookie in ${options.cookiesFile}.`,
      );
    }
    const { [LOGIN_COOKIE]: _legacyLogin, ...rotated } = this.state.cookies ?? {};
    // Older state files carried the login cookie; it is dropped on the next save.
    const sameLogin =
      this.state.sessionKey === sessionFingerprint(exported[LOGIN_COOKIE]) || _legacyLogin === exported[LOGIN_COOKIE];
    this.cookies = sameLogin ? { ...exported, ...rotated } : exported;
    delete this.cookies.rur;
    if (_legacyLogin !== undefined) {
      // Rewrite a state file from an older version now, not at the next cookie change, so the login leaves the disk.
      this.saveState();
    }
  }

  get deviceId(): string {
    return this.state.deviceId;
  }

  get viewerFbid(): string | undefined {
    return this.state.viewerFbid;
  }

  set viewerFbid(value: string | undefined) {
    if (value && value !== this.state.viewerFbid) {
      this.state.viewerFbid = value;
      this.saveState();
    }
  }

  get actorId(): string {
    if (!this.tokens) {
      throw new InstagramWebError("Instagram page tokens are not loaded yet.");
    }
    return this.tokens.actorId;
  }

  cookieHeader(): string {
    return Object.entries(this.cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  get userAgent(): string {
    return WEB_UA;
  }

  private saveState(): void {
    const tmp = `${this.options.stateFile}.tmp`;
    mkdirSync(path.dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    const { [LOGIN_COOKIE]: login, ...cookies } = this.cookies;
    const state: PersistedState = { ...this.state, cookies, sessionKey: login ? sessionFingerprint(login) : undefined };
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.options.stateFile);
  }

  private absorbCookies(res: Response): void {
    let changed = false;
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";", 1)[0] ?? "";
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (at <= 0 || name === "rur") {
        continue;
      }
      if (value === "" || value === '""') {
        continue;
      }
      if (this.cookies[name] !== value) {
        this.cookies[name] = value;
        changed = true;
      }
    }
    if (changed) {
      this.saveState();
    }
  }

  private async request(url: string, init: RequestInit & { headers?: Record<string, string> }): Promise<Response> {
    const res = await this.fetchImpl(url, {
      ...init,
      redirect: "manual",
      headers: {
        "User-Agent": WEB_UA,
        "Accept-Language": "en-GB,en;q=0.9",
        Cookie: this.cookieHeader(),
        ...init.headers,
      },
    });
    this.absorbCookies(res);
    return res;
  }

  /** Numeric id of the signed-in account, from the cookie export. */
  get userId(): string | undefined {
    return this.cookies.ds_user_id;
  }

  /** Username of the signed-in account as the inbox page states it. Needs bootstrap() first. */
  get viewerUsername(): string | undefined {
    const id = this.userId;
    const at = id ? this.html.indexOf(`"id":"${id}"`) : -1;
    return at < 0 ? undefined : /"username":"([A-Za-z0-9._]{1,30})"/.exec(this.html.slice(at, at + 6000))?.[1];
  }

  private async loadInboxHtml(): Promise<string> {
    const res = await this.request(`${ORIGIN}/direct/inbox/`, { method: "GET" });
    const text = res.status === 200 ? await res.text() : "";
    if (res.status !== 200 || text.slice(0, 3000).includes("not-logged-in")) {
      throw new InstagramSessionExpiredError(`inbox page: HTTP ${res.status}`);
    }
    return text;
  }

  async bootstrap(force = false): Promise<void> {
    if (this.tokens && !force && this.now() - this.tokensAt < TOKEN_TTL_MS) {
      return;
    }
    const html = await this.loadInboxHtml();
    const pick = (pattern: RegExp) => pattern.exec(html)?.[1];
    const fbDtsg = pick(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/) ?? pick(/"dtsg":\{"token":"([^"]+)"/);
    const lsd = pick(/"LSD",\[\],\{"token":"([^"]+)"/);
    const actorId = pick(/"actorID":"(\d+)"/);
    const rev = pick(/"server_revision":(\d+)/);
    if (!fbDtsg || !lsd || !actorId || !rev) {
      throw new InstagramWebError("Could not read Instagram page tokens (the website may have changed).");
    }
    this.tokens = {
      fbDtsg,
      lsd,
      actorId,
      rev,
      fbDtsgFull: pick(/"(NA[A-Za-z0-9_-]{20,}:\d{10,}:\d{9,})"/),
      hs: pick(/"haste_session":"([^"]+)"/),
      hsi: pick(/"hsi":"(\d+)"/),
      spinT: pick(/"__spin_t":(\d+)/),
      spinB: pick(/"__spin_b":"([^"]+)"/) ?? "trunk",
    };
    this.tokensAt = this.now();
    this.html = html;
  }

  /** Reads current operation ids from the website's script bundles after Instagram ships a new build. */
  async refreshDocIds(): Promise<void> {
    const html = (this.html || (await this.loadInboxHtml())).replaceAll("\\/", "/");
    const sources = [...new Set(html.match(/https:\/\/static\.cdninstagram\.com\/rsrc\.php\/[^"\\]+\.js[^"\\]*/g) ?? [])];
    const pattern = /__d\("(\w+)_instagramRelayOperation",\[\],\(function\(\w(?:,\w)*\)\{\w\.exports="(\d+)"/g;
    const found: Record<string, string> = {};
    const bodies = await Promise.all(
      sources.map(async (source) => {
        try {
          return await (await this.fetchImpl(source, { headers: { "User-Agent": WEB_UA } })).text();
        } catch {
          return "";
        }
      }),
    );
    for (const body of bodies) {
      for (const match of body.matchAll(pattern)) {
        if (match[1] && match[2] && match[1] in DEFAULT_DOC_IDS) {
          found[match[1]] = match[2];
        }
      }
    }
    if (Object.keys(found).length === 0) {
      throw new InstagramWebError("Instagram operation ids were not found in the website bundles.");
    }
    this.state.docIds = { ...this.state.docIds, ...found };
    this.saveState();
  }

  private pageParams(tokens: PageTokens, signingToken: string): Record<string, string> {
    return {
      __d: "www",
      __user: "0",
      __a: "1",
      __req: randomInt(1, 61).toString(16),
      __hs: tokens.hs ?? "",
      dpr: "1",
      __ccg: "EXCELLENT",
      __rev: tokens.rev,
      __hsi: tokens.hsi ?? "",
      __comet_req: "7",
      fb_dtsg: signingToken,
      jazoest: jazoest(signingToken),
      lsd: tokens.lsd,
      __spin_r: tokens.rev,
      __spin_b: tokens.spinB,
      __spin_t: tokens.spinT ?? "",
    };
  }

  private async paced<T>(write: boolean, task: () => Promise<T>): Promise<T> {
    if (!write) {
      return await task();
    }
    const run = this.writeChain.then(async () => {
      const wait = this.lastWriteAt + WRITE_MIN_INTERVAL_MS - this.now();
      if (wait > 0) {
        await this.sleep(wait + randomInt(0, 800));
      }
      try {
        return await task();
      } finally {
        this.lastWriteAt = this.now();
      }
    });
    this.writeChain = run.catch(() => undefined);
    return await run;
  }

  async graphql<T = Record<string, unknown>>(
    name: string,
    variables: Record<string, unknown>,
    options: { write?: boolean; retry?: boolean; unpaced?: boolean } = {},
  ): Promise<T> {
    await this.bootstrap();
    const tokens = this.tokens as PageTokens;
    const docId = this.state.docIds?.[name] ?? DEFAULT_DOC_IDS[name];
    if (!docId) {
      throw new InstagramWebError(`No operation id for ${name}.`);
    }
    const body = new URLSearchParams({
      av: tokens.actorId,
      ...this.pageParams(tokens, tokens.fbDtsg),
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: name,
      server_timestamps: "true",
      variables: JSON.stringify(variables),
      doc_id: docId,
    });
    // Reactions and "seen" are tiny status signals that must follow the agent's progress closely, so they skip the
    // pause that spaces out real writes such as messages.
    const res = await this.paced(options.write === true && options.unpaced !== true, () =>
      this.request(`${ORIGIN}/api/graphql`, {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-FB-Friendly-Name": name,
          "X-FB-LSD": tokens.lsd,
          "X-CSRFToken": this.cookies.csrftoken ?? "",
          "X-IG-App-ID": APP_ID,
          "X-ASBD-ID": ASBD_ID,
          Origin: ORIGIN,
          Referer: `${ORIGIN}/direct/inbox/`,
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Dest": "empty",
        },
      }),
    );
    const raw = (await res.text()).replace(/^for \(;;\);/, "");
    let json: { data?: T; error?: number; errorSummary?: string; errors?: unknown };
    try {
      json = JSON.parse(raw) as typeof json;
    } catch {
      throw new InstagramWebError(`${name}: HTTP ${res.status} without JSON`, raw.slice(0, 300));
    }
    const canRetry = options.retry !== false;
    const retry = async (refreshIds: boolean) => {
      await this.bootstrap(true);
      if (refreshIds) {
        await this.refreshDocIds();
      }
      return await this.graphql<T>(name, variables, { ...options, retry: false });
    };
    if (json.error !== undefined && json.data === undefined) {
      if (canRetry && RELOAD_ERROR_CODES.has(json.error)) {
        return await retry(json.error === 1357054);
      }
      if (json.error === 1357001) {
        throw new InstagramSessionExpiredError(json.errorSummary);
      }
      throw new InstagramWebError(`${name}: Instagram error ${json.error} ${json.errorSummary ?? ""}`);
    }
    if (json.errors && !json.data) {
      const text = JSON.stringify(json.errors).slice(0, 400).toLowerCase();
      if (text.includes("logged out") || text.includes("1675002")) {
        if (canRetry) {
          return await retry(false);
        }
        throw new InstagramSessionExpiredError(json.errors);
      }
      if (canRetry && (text.includes("doc_id") || text.includes("persisted"))) {
        return await retry(true);
      }
      throw new InstagramWebError(`${name}: GraphQL errors`, json.errors);
    }
    return json.data as T;
  }

  /** Uploads a JPEG for a direct message and returns the attachment id Instagram assigned. */
  async uploadMessagePhoto(threadId: string, jpeg: Uint8Array, fileName: string): Promise<string> {
    await this.bootstrap();
    const tokens = this.tokens as PageTokens;
    const query = new URLSearchParams({
      ...this.pageParams(tokens, tokens.fbDtsgFull ?? tokens.fbDtsg),
      __crn: "comet.igweb.PolarisDirectInboxRoute",
    });
    const res = await this.paced(true, () =>
      this.request(`https://rupload.instagram.com/messenger_image/${randomUUID()}?${query.toString()}`, {
        method: "POST",
        body: jpeg as BodyInit,
        headers: {
          image_type: "FILE_ATTACHMENT",
          Offset: "0",
          "X-Entity-Length": String(jpeg.byteLength),
          "X-Entity-Type": "image/jpeg",
          "X-Entity-Name": fileName.replace(/\.[^.]+$/, "") + ".jpg",
          "X-IG-D": "www",
          "X-ASBD-ID": ASBD_ID,
          Origin: ORIGIN,
          Referer: `${ORIGIN}/direct/t/${threadId}/`,
        },
      }),
    );
    const json = (await res.json().catch(() => ({}))) as { media_id_str?: string; media_id?: string | number };
    const id = json.media_id_str ?? (json.media_id === undefined ? "" : String(json.media_id));
    if (!id) {
      throw new InstagramWebError(`Photo upload failed with HTTP ${res.status}.`, json);
    }
    return id;
  }
}

export const INSTAGRAM_APP_ID = APP_ID;
