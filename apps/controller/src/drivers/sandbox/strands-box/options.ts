import type { ErrorDetail } from "@openclaw-enterprise/contracts";
import {
  defaultStrandsBoxNetworkEgressMode,
  type StrandsBoxNetworkEgressMode,
  validStockConfiguration,
  validStrandsBoxNetworkMode,
} from "./model.ts";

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
    readonly network: {
      readonly endpoints: readonly { readonly host: string; readonly ports: readonly number[] }[];
      readonly egressMode?: "pinned-endpoints" | "public-https-443";
      readonly excludedCidrs?: readonly string[];
    };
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
      required: ["network"],
      additionalProperties: false,
      properties: {
        deploymentNetworkGrants: { type: "boolean" },
        network: {
          type: "object",
          required: ["endpoints"],
          additionalProperties: false,
          properties: {
            endpoints: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                required: ["host", "ports"],
                additionalProperties: false,
                properties: {
                  host: {
                    type: "string",
                    minLength: 1,
                    maxLength: 253,
                    pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$",
                  },
                  ports: {
                    type: "array",
                    minItems: 1,
                    maxItems: 16,
                    uniqueItems: true,
                    items: { type: "integer", minimum: 1, maximum: 65535 },
                  },
                },
              },
            },
            egressMode: {
              type: "string",
              enum: ["pinned-endpoints", "public-https-443"],
            },
            excludedCidrs: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: { type: "string", minLength: 3, maxLength: 43 },
            },
          },
        },
      },
    },
  },
});

export function validateConfiguration(input: Readonly<StrandsBoxOptions>): readonly ErrorDetail[] {
  const errors: ErrorDetail[] = [];
  if (
    input.policy?.network &&
    !validStrandsBoxNetworkMode(input.policy.network, defaultStrandsBoxNetworkEgressMode(input))
  ) {
    errors.push({
      path: "/policy/network",
      code: "INVALID_VALUE",
      message:
        "Use egressMode public-https-443 (stock launcher default; port 443 endpoints only, optional non-empty unique canonical excludedCidrs for non-RFC1918 cluster ranges) or pinned-endpoints (receiver default and stock opt-out; without excludedCidrs).",
    });
  }
  if (input.kubernetes?.stockLauncher !== undefined && !validStockConfiguration(input)) {
    errors.push({
      path: "/kubernetes/stockLauncher",
      code: "INVALID_VALUE",
      message:
        "Stock Box requires a tenant namespace, oce-strands-box-v0.3.1.json, and approved HTTPS endpoints.",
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

export function runtimeHashOptions(
  options: StrandsBoxOptions,
  networkEgressMode: StrandsBoxNetworkEgressMode,
) {
  // Preserve the exact pre-change hash when effective egressMode is pinned-endpoints
  // (the receiver default and stock opt-out), so interrupted deployments and retained
  // resources prepared before egressMode existed adopt cleanly across upgrades.
  // Under public-https-443, include egressMode explicitly so stock defaults and
  // explicit public-https-443 configs share one canonical hash distinct from pinned-endpoints.
  let normalizedNetwork = options.policy.network;
  if (networkEgressMode === "pinned-endpoints") {
    if (Object.hasOwn(normalizedNetwork, "egressMode")) {
      const { egressMode: _pinned, ...restNetwork } = normalizedNetwork;
      normalizedNetwork = restNetwork;
    }
  } else if (normalizedNetwork.egressMode !== "public-https-443") {
    normalizedNetwork = { ...normalizedNetwork, egressMode: "public-https-443" };
  }

  // The admission switch affects new revisions only. Saved policy owns existing grants.
  return { kubernetes: options.kubernetes, policy: { network: normalizedNetwork } };
}

export function legacyStockHashOptions(options: StrandsBoxOptions) {
  if (
    options.kubernetes.stockLauncher === undefined ||
    options.policy.network.egressMode !== undefined ||
    options.policy.network.excludedCidrs !== undefined
  ) {
    return undefined;
  }
  return {
    kubernetes: options.kubernetes,
    policy: { network: options.policy.network },
  };
}
