import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { instagramPlugin } from "./src/channel.js";

export default defineSetupPluginEntry(instagramPlugin);
