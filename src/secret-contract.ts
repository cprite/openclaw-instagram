import { createSimpleChannelSecretContract } from "openclaw/plugin-sdk/channel-secret-basic-runtime";

/**
 * Declares `channels.instagram.cookies` as a credential. OpenClaw then resolves a SecretRef there for the
 * Gateway, moves a value entered during setup into its secret storage, and covers the field in
 * `openclaw secrets audit`.
 */
export const channelSecrets = createSimpleChannelSecretContract({
  channelKey: "instagram",
  label: "Instagram",
  accountFields: [],
  channelFields: ["cookies"],
  mode: "channel-only",
});

export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets;
