import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/routing";
import type { ChannelSetupDmPolicy, ChannelSetupWizard, WizardPrompter } from "openclaw/plugin-sdk/setup";
import {
  createAllowFromSection,
  createStandardChannelSetupStatus,
  createTopLevelChannelDmPolicy,
  patchTopLevelChannelConfigSection,
  setSetupChannelEnabled,
  splitSetupEntries,
} from "openclaw/plugin-sdk/setup";
import { promptResolvedAllowFrom } from "openclaw/plugin-sdk/setup-runtime";
import { resolveInstagramAccount } from "./accounts.js";
import { isNumericInstagramId, normalizeInstagramAllowEntry } from "./normalize.js";
import {
  applyInstagramToolsMode,
  describeCookieExportProblem,
  type InstagramToolsMode,
  readInstagramCookieExport,
  instagramSetupAdapter,
} from "./setup-core.js";
import { CHANNEL_ID, type CoreConfig } from "./types.js";
import { InstagramDirect } from "./web/dm.js";
import { InstagramSessionExpiredError, InstagramWebSession } from "./web/session.js";
import { fetchInstagramSelf, normalizeInstagramUsername, resolveInstagramSenders } from "./web/users.js";

const channel = CHANNEL_ID;
const DOCS = "Docs: https://github.com/cprite/openclaw-instagram#readme";
const ALLOW_FROM_TITLE = "Instagram access list";
const ALLOW_FROM_MESSAGE = "Who may message the agent? (Instagram usernames or numeric ids)";
const ALLOW_FROM_PLACEHOLDER = "@your.username, 123456789012345";

const ALLOW_FROM_HELP = [
  "List the people whose direct messages the agent answers.",
  "Type usernames; the wizard turns them into Instagram's numeric messaging ids.",
  "A username can only be resolved when that person already has a chat with this account:",
  "one message is enough, and it may still be waiting under message requests.",
  "Multiple entries: separate them with commas.",
];

type AllowFromResolution = { input: string; resolved: boolean; id: string | null };

function openDirect(cfg: CoreConfig, accountId?: string): InstagramDirect {
  const account = resolveInstagramAccount({ cfg, accountId });
  return new InstagramDirect(
    new InstagramWebSession({ cookies: account.cookies, cookiesFile: account.cookiesFile, stateFile: account.stateFile }),
  );
}

/** In the CLI a login that already sits in secret storage cannot be read back, so Instagram cannot be asked. */
function canReachInstagram(cfg: CoreConfig, accountId?: string): boolean {
  const account = resolveInstagramAccount({ cfg, accountId });
  return account.configured && (account.cookiesSource === "file" || Boolean(account.cookies));
}

function parseAllowFromId(raw: string): string | null {
  const entry = normalizeInstagramAllowEntry(raw);
  return isNumericInstagramId(entry) ? entry : null;
}

/** Numeric ids pass through; usernames are looked up among the account's chats. */
export async function resolveInstagramAllowFromEntries(params: {
  cfg: CoreConfig;
  accountId?: string;
  entries: string[];
  direct?: InstagramDirect;
}): Promise<AllowFromResolution[]> {
  const names = params.entries.filter((entry) => !parseAllowFromId(entry));
  const found =
    names.length > 0
      ? await resolveInstagramSenders(params.direct ?? openDirect(params.cfg, params.accountId), names)
      : new Map<string, { id: string }>();
  return params.entries.map((input) => {
    const id = parseAllowFromId(input) ?? found.get(normalizeInstagramUsername(input) ?? "")?.id ?? null;
    return { input, resolved: Boolean(id), id };
  });
}

const setAllowFrom = (cfg: CoreConfig, allowFrom: string[]): CoreConfig =>
  patchTopLevelChannelConfigSection({ cfg, channel, enabled: true, patch: { dmPolicy: "allowlist", allowFrom } }) as CoreConfig;

const instagramDmPolicy: ChannelSetupDmPolicy = createTopLevelChannelDmPolicy({
  label: "Instagram",
  channel,
  policyKey: "channels.instagram.dmPolicy",
  allowFromKey: "channels.instagram.allowFrom",
  getCurrent: (cfg) => (cfg as CoreConfig).channels?.instagram?.dmPolicy ?? "allowlist",
  getAllowFrom: (cfg) => (cfg as CoreConfig).channels?.instagram?.allowFrom,
  promptAllowFrom: async ({ cfg, prompter, accountId }) => {
    const account = resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId });
    await prompter.note(ALLOW_FROM_HELP.join("\n"), ALLOW_FROM_TITLE);
    const allowFrom = await promptResolvedAllowFrom({
      prompter,
      existing: account.config.allowFrom ?? [],
      token: canReachInstagram(cfg as CoreConfig, accountId) ? "available" : null,
      message: ALLOW_FROM_MESSAGE,
      placeholder: ALLOW_FROM_PLACEHOLDER,
      label: ALLOW_FROM_TITLE,
      parseInputs: splitSetupEntries,
      parseId: parseAllowFromId,
      invalidWithoutTokenNote: "Without a signed-in account only numeric ids can be used here.",
      resolveEntries: ({ entries }) =>
        resolveInstagramAllowFromEntries({ cfg: cfg as CoreConfig, accountId, entries }),
    });
    if (allowFrom.length > 0) {
      await prompter.note(
        [
          "On the access list now (Instagram messaging ids):",
          ...allowFrom.map((id) => `  ${id}`),
          "If the setup later asks for your personal Instagram user ID, enter your id from this list.",
        ].join("\n"),
        ALLOW_FROM_TITLE,
      );
    }
    return setAllowFrom(cfg as CoreConfig, allowFrom);
  },
});

function currentToolsMode(cfg: CoreConfig): InstagramToolsMode {
  if (!cfg.channels?.[CHANNEL_ID]?.tools?.enabled) {
    return "off";
  }
  const server = (cfg as { mcp?: { servers?: Record<string, { toolFilter?: unknown }> } }).mcp?.servers?.instagram;
  return server?.toolFilter ? "read" : "all";
}

/** Chatting needs nothing else. This step optionally adds tools so the agent can also look things up or act. */
async function promptInstagramTools(cfg: CoreConfig, prompter: WizardPrompter): Promise<CoreConfig> {
  const current = currentToolsMode(cfg);
  const mode = await prompter.select<InstagramToolsMode>({
    message: "Also give the agent Instagram tools? (Chatting works without them.)",
    options: [
      { value: "off", label: "No, chat only" },
      { value: "read", label: "Lookups only", hint: "profiles, posts, comments, followers, search" },
      {
        value: "all",
        label: "Everything",
        hint: "also reads all chats, likes, follows, comments, publishes and deletes",
      },
    ],
    initialValue: current,
  });
  if (mode === current) {
    return cfg;
  }
  const applied = applyInstagramToolsMode(cfg, mode);
  if (applied.problem) {
    await prompter.note(applied.problem, "Instagram tools");
    return cfg;
  }
  if (mode !== "off") {
    await prompter.note(
      [
        "Added the MCP server \"instagram\" (Open Instagram API) to this config.",
        "The Gateway starts its local API with the stored login, so the cookies are not copied anywhere.",
        "Everyone on the access list can make the agent use these tools; there is no approval step.",
        'The agent needs a tool profile that shows MCP tools ("messaging" or "coding", not "minimal").',
      ].join("\n"),
      "Instagram tools",
    );
  }
  return applied.cfg;
}

export const instagramSetupWizard: ChannelSetupWizard = {
  channel,
  status: createStandardChannelSetupStatus({
    channelLabel: "Instagram",
    configuredLabel: "signed in",
    unconfiguredLabel: "needs a cookie export",
    configuredHint: "personal account, direct messages",
    unconfiguredHint: "personal account, direct messages (unofficial)",
    configuredScore: 1,
    unconfiguredScore: 0,
    includeStatusLine: true,
    resolveConfigured: ({ cfg, accountId }) => resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId }).configured,
  }),
  introNote: {
    title: "Instagram setup",
    lines: [
      "Connects one personal Instagram account; the agent answers its direct messages.",
      "No Business account, Facebook Page or Meta app is needed.",
      "",
      "Unofficial: this uses your instagram.com login the way the website does.",
      "Instagram may restrict accounts that behave like bots. Use an account you can afford to lose access to.",
      "",
      "You need a cookie export of instagram.com:",
      "1. Sign in to instagram.com in a desktop browser.",
      '2. Export the site\'s cookies to a file with a cookie extension ("Cookie-Editor" or "Get cookies.txt LOCALLY").',
      "3. Give the path of that file in the next step. The cookies go into OpenClaw's secret storage,",
      "   and you can delete the download afterwards.",
      DOCS,
    ],
    shouldShow: ({ cfg, accountId }) => !resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId }).configured,
  },
  stepOrder: "text-first",
  credentials: [],
  textInputs: [
    {
      inputKey: "cookiesFile",
      message: "Path to the instagram.com cookie export",
      placeholder: "~/Downloads/instagram-cookies.json",
      required: true,
      confirmCurrentValue: true,
      keepPrompt: () => "An Instagram login is already stored. Keep it?",
      currentValue: ({ cfg, accountId }) => {
        const account = resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId });
        if (!account.configured) {
          return undefined;
        }
        return account.cookiesSource === "secret" ? "stored in OpenClaw's secret storage" : account.cookiesFile;
      },
      validate: ({ value }) => describeCookieExportProblem(value),
      applySet: async ({ cfg, value }) =>
        patchTopLevelChannelConfigSection({
          cfg,
          channel,
          enabled: true,
          // OpenClaw moves this value into its secret storage when the setup is saved.
          clearFields: ["cookiesFile"],
          patch: { cookies: readInstagramCookieExport(value) },
        }),
    },
  ],
  allowFrom: createAllowFromSection({
    helpTitle: ALLOW_FROM_TITLE,
    helpLines: ALLOW_FROM_HELP,
    message: ALLOW_FROM_MESSAGE,
    placeholder: ALLOW_FROM_PLACEHOLDER,
    invalidWithoutCredentialNote: "Without a signed-in account only numeric ids can be used here.",
    parseId: parseAllowFromId,
    resolveEntries: ({ cfg, accountId, entries }) =>
      resolveInstagramAllowFromEntries({ cfg: cfg as CoreConfig, accountId, entries }),
    apply: ({ cfg, allowFrom }) => setAllowFrom(cfg as CoreConfig, allowFrom),
  }),
  finalize: async ({ cfg, accountId, prompter }) => {
    const account = resolveInstagramAccount({ cfg: cfg as CoreConfig, accountId });
    if (!account.configured) {
      return;
    }
    if (!canReachInstagram(cfg as CoreConfig, accountId)) {
      await prompter.note(
        [
          "The stored Instagram login was kept. It sits in secret storage, so this setup cannot check it.",
          "Check the connection with: openclaw channels status --probe",
          "To add people by username, run the setup again with a fresh cookie export.",
        ].join("\n"),
        "Instagram login",
      );
      return { cfg: await promptInstagramTools(cfg as CoreConfig, prompter) };
    }
    let next = cfg;
    let loginWorks = false;
    const progress = prompter.progress("Checking the Instagram login");
    try {
      const direct = openDirect(cfg as CoreConfig, accountId);
      const self = await fetchInstagramSelf(direct.session);
      progress.stop(self && self.username !== self.id ? `Signed in as @${self.username}` : "Instagram login works");
      loginWorks = true;
    } catch (error) {
      progress.stop("Instagram login check failed");
      await prompter.note(
        error instanceof InstagramSessionExpiredError
          ? [
              "Instagram did not accept these cookies: the login has expired or was signed out.",
              "Sign in to instagram.com again, export fresh cookies and run this setup once more.",
            ].join("\n")
          : [
              `Could not reach Instagram to check the login (${error instanceof Error ? error.message : String(error)}).`,
              "The settings are saved; `openclaw channels status --probe` checks again later.",
            ].join("\n"),
        "Instagram login",
      );
    }
    const policy = account.config.dmPolicy ?? "allowlist";
    if (loginWorks && policy === "allowlist" && (account.config.allowFrom ?? []).length === 0) {
      const addNow = await prompter.confirm({
        message: "Nobody may message the agent yet. Add yourself or others to the access list now?",
        initialValue: true,
      });
      if (addNow && instagramDmPolicy.promptAllowFrom) {
        next = await instagramDmPolicy.promptAllowFrom({ cfg: next, prompter, accountId });
      } else {
        await prompter.note(
          [
            "Until someone is on the access list the agent answers nobody.",
            'Add people later with "openclaw channels add" (choose Instagram, then DM access),',
            "or set channels.instagram.allowFrom yourself.",
          ].join("\n"),
          ALLOW_FROM_TITLE,
        );
      }
    }
    return { cfg: await promptInstagramTools(next as CoreConfig, prompter) };
  },
  completionNote: {
    title: "Instagram: next steps",
    lines: [
      "Restart the gateway, then send the account a direct message from an allowed profile.",
      "Only people on the access list get answers; everyone else is ignored.",
      'To let the agent set reminders and scheduled jobs for you, choose "Set up my operator account"',
      "when this setup asks about administration from chat.",
      "Check the connection: openclaw channels status --probe",
      DOCS,
    ],
  },
  dmPolicy: instagramDmPolicy,
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
};

export { instagramSetupAdapter, DEFAULT_ACCOUNT_ID as INSTAGRAM_SETUP_ACCOUNT_ID };
