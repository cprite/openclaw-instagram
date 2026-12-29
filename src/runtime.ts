import { createPluginRuntimeStore, type PluginRuntime } from "openclaw/plugin-sdk/runtime-store";

const {
  setRuntime: setInstagramRuntime,
  getRuntime: getInstagramRuntime,
  tryGetRuntime: getOptionalInstagramRuntime,
} = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "instagram",
  errorMessage: "Instagram runtime not initialized",
});
export { getInstagramRuntime, getOptionalInstagramRuntime, setInstagramRuntime };
