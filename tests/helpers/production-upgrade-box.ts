import { selection } from "../fixtures/strands-box.ts";

export function managedBoxDrivers() {
  const box = selection();
  const stockLauncher = {
    namespace: "oce-0123456789abcde",
    agentGrants: [
      {
        agentId: "agt_00000000-0000-4000-8000-000000000001",
        sourceId: "cs_00000000-0000-4000-8000-000000000002",
        profile: "openai-responses",
        allowRepositoryAccess: false,
      },
    ],
  };
  return {
    token_service: { id: "occ", configuration: {} },
    sandbox: {
      id: "strands-box-sandbox",
      configuration: { ...box, kubernetes: { ...box.kubernetes, stockLauncher } },
    },
  };
}
