import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { instagramPlugin } from "./src/channel.js";
import { setInstagramRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "instagram",
  name: "Instagram",
  description: "Instagram direct messages for a personal account, using your instagram.com session.",
  plugin: instagramPlugin,
  setRuntime: setInstagramRuntime,
});
