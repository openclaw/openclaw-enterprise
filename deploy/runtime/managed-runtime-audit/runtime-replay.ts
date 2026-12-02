// The Gateway image copies the standalone module here when it packages this plugin.
export {
  createRuntimeAuditReplaySigner,
  runtimeAuditReplayVerifier,
} from "../../../packages/audit/src/runtime-replay.ts";
