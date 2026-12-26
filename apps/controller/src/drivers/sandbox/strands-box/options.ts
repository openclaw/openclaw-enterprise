import {
  SandboxNetworkPoliciesSchema,
  type SandboxNetworkPolicyRule,
  type ErrorDetail,
} from "@openclaw-enterprise/contracts";
import { validStockConfiguration } from "./model.ts";
import { ordinaryDefaults, strandsBoxDefaults } from "./network.ts";

export interface StrandsBoxOptions {
  readonly kubernetes: {
    readonly seccompProfile: string;
    readonly stockLauncher?: {
      readonly namespace: string;
    };
    readonly nodeSelector: Readonly<Record<string, string>>;
    readonly controlPlanePeer: {
      readonly namespace: string;
      readonly podLabels: Readonly<Record<string, string>>;
    };
  };
  readonly policy: {
    readonly deploymentNetworkGrants?: boolean;
    readonly networkPolicies: readonly SandboxNetworkPolicyRule[];
  };
}

export const configurationSchema = Object.freeze({
  type: "object",
  required: ["kubernetes", "policy"],
  additionalProperties: false,
  properties: {
    kubernetes: {
      type: "object",
      required: ["seccompProfile", "nodeSelector", "controlPlanePeer"],
      additionalProperties: false,
      properties: {
        stockLauncher: {
          type: "object",
          additionalProperties: false,
          required: ["namespace"],
          properties: {
            namespace: { type: "string", minLength: 1, maxLength: 63 },
          },
        },
        seccompProfile: { type: "string", minLength: 1, maxLength: 240 },
        controlPlanePeer: {
          type: "object",
          required: ["namespace", "podLabels"],
          additionalProperties: false,
          properties: {
            namespace: { type: "string", minLength: 1 },
            podLabels: {
              type: "object",
              minProperties: 1,
              additionalProperties: { type: "string", minLength: 1 },
            },
          },
        },
        nodeSelector: {
          type: "object",
          minProperties: 1,
          additionalProperties: { type: "string", minLength: 1 },
        },
      },
    },
    policy: {
      type: "object",
      required: ["networkPolicies"],
      additionalProperties: false,
      properties: {
        deploymentNetworkGrants: { type: "boolean" },
        networkPolicies: SandboxNetworkPoliciesSchema,
      },
    },
  },
});

export function validateConfiguration(input: Readonly<StrandsBoxOptions>): readonly ErrorDetail[] {
  const errors: ErrorDetail[] = [];
  try {
    ordinaryDefaults(strandsBoxDefaults(input.policy.networkPolicies));
  } catch {
    errors.push({
      path: "/policy/networkPolicies",
      code: "INVALID_VALUE",
      message:
        "Use unique names and whole-Agent HTTP and HTTPS destinations. Box requires /** and does not support TLS passthrough or protocol presets.",
    });
  }
  if (input.kubernetes?.stockLauncher !== undefined && !validStockConfiguration(input)) {
    errors.push({
      path: "/kubernetes/stockLauncher",
      code: "INVALID_VALUE",
      message: "Stock Box requires a tenant namespace and oce-strands-box-v0.3.1.json.",
    });
  }
  const profile = input.kubernetes?.seccompProfile;
  if (
    typeof profile !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(profile) ||
    profile.split("/").some((part) => ["", ".", ".."].includes(part))
  ) {
    errors.push({
      path: "/kubernetes/seccompProfile",
      code: "INVALID_VALUE",
      message: "Use an exact node-local relative profile path without traversal.",
    });
  }
  // The receiver build runs only on Linux AArch64; stock Box 0.3.3 also runs on x86-64.
  const arch = input.kubernetes?.nodeSelector?.["kubernetes.io/arch"];
  if (arch !== "arm64" && (arch !== "amd64" || input.kubernetes?.stockLauncher === undefined)) {
    errors.push({
      path: "/kubernetes/nodeSelector",
      code: "INVALID_VALUE",
      message: "Select explicitly qualified ARM64 nodes, or AMD64 nodes with the stock launcher.",
    });
  }
  return errors;
}
