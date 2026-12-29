import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { instagramPlugin } from "./src/channel.js";
import { setInstagramRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "instagram",
  name: "Instagram",
  description: "Talk to your agent over Instagram DMs. No Business account, no Meta app: a personal account is enough.",
  plugin: instagramPlugin,
  setRuntime: setInstagramRuntime,
});
