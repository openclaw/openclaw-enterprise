import {
  registerDeploymentHandoffCases,
  registerStopAndDeleteCases,
  registerTransportCases,
} from "./postgres-agent-provisioning-handoff-cases.ts";

registerStopAndDeleteCases();
registerTransportCases();
registerDeploymentHandoffCases();
