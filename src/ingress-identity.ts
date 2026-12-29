import { defineStableChannelIngressIdentity } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { InstagramMessage } from "./web/dm.js";
import { isNumericInstagramId, normalizeInstagramAllowEntry } from "./normalize.js";

export const instagramIngressIdentity = defineStableChannelIngressIdentity({
  key: "instagram-id",
  authentication: "asserted",
  normalizeEntry: (value: string) => {
    const entry = normalizeInstagramAllowEntry(value);
    return isNumericInstagramId(entry) ? entry : null;
  },
  normalizeSubject: (value: string) => normalizeInstagramAllowEntry(value),
  sensitivity: "pii",
  aliases: [
    {
      key: "instagram-username",
      kind: "plugin:instagram-username" as const,
      normalizeEntry: (value: string) => {
        const entry = normalizeInstagramAllowEntry(value);
        return entry && entry !== "*" && !isNumericInstagramId(entry) ? entry : null;
      },
      normalizeSubject: (value: string) => normalizeInstagramAllowEntry(value),
      authentication: "mutable",
      sensitivity: "pii",
    },
  ],
  isWildcardEntry: (entry: string) => normalizeInstagramAllowEntry(entry) === "*",
  resolveEntryId: ({ entryIndex, fieldKey }: { entryIndex: number; fieldKey: string }) =>
    `instagram-entry-${entryIndex + 1}:${fieldKey === "instagram-username" ? "username" : "id"}`,
});

export function createInstagramIngressSubject(message: InstagramMessage) {
  return {
    stableId: message.senderFbid ?? "",
    aliases: {
      "instagram-username": normalizeInstagramAllowEntry(message.senderUsername ?? "") || undefined,
    },
  };
}
