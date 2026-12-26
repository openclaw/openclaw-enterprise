import matrix from "./test-suites/qa-matrix.json" with { type: "json" };

// Both CI registration and the result verifier require an observable stage
// for every selected outcome. A selector may reuse an Agent for several stages.
export function matrixStages(podman: boolean) {
  const selectors = matrix.files[0]!.ownership.selectors;
  const sources = selectors["console-secrets"].outcomes;
  const model = selectors["model-ui"].outcomes;
  const chat = "human and service HTTP turns and isolated conversations";
  const gateway = "Source authorization, native Gateway delivery and revision cleanup";
  // Shared deployment and cleanup identify the Agent but prove no feature.
  // Gateway workers stop their Agent and verify Secret removal inside the check.
  const features = new Map<string, { stage: string; path: string }[]>([
    ["http-chat", [{ stage: chat, path: selectors["http-chat"].scenario }]],
    [
      "agent-audit",
      [
        {
          stage: "authorized Agent reads and linked deployment audit records",
          path: selectors["agent-audit"].scenario,
        },
      ],
    ],
    [
      "console-secrets",
      [
        {
          stage: "Console Credential Source lifecycle and Configuration references",
          path: sources["source-binding"],
        },
        {
          stage: "Console Namespace deletion blockers",
          path: sources["namespace-deletion-blocker"],
        },
      ],
    ],
    [
      "model-ui",
      [
        {
          stage: "real model nonce, unauthenticated denial and exact identity",
          path: model["browser-reply"],
        },
        {
          stage: podman
            ? "dedicated configured-provider Source and real model turn"
            : "embedded configured-provider Source and real model turn",
          path: model["provider-change"],
        },
        {
          stage: "trusted native UI and live WebSocket model response",
          path: model["browser-reply"],
        },
      ],
    ],
    [
      "gateway-startup-credentials",
      [{ stage: gateway, path: selectors["gateway-startup-credentials"].scenario }],
    ],
    [
      "vault-gateway-startup-credentials",
      [{ stage: gateway, path: selectors["vault-gateway-startup-credentials"].scenario }],
    ],
    [
      "teams",
      [
        {
          stage: "Teams credential refusal preserves the serving Agent",
          path: selectors.teams.scenario,
        },
      ],
    ],
  ]);
  return { features, chat, gateway };
}
