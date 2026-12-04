import { asRecord } from "@openclaw-enterprise/utils";
import Type from "typebox";
import { Check } from "typebox/value";

import {
  deriveSharedCookieDomain,
  hostnameMatchesSharedCookieDomain,
  normalizeSharedCookieDomain,
} from "../auth/configuration.ts";
import {
  isKubernetesNamespaceName,
  isKubernetesResourceName,
} from "../drivers/compute/kubernetes/resource-name.ts";
import type { KubernetesGatewayRoutingOptions } from "../drivers/compute/kubernetes/index.ts";
import {
  ChartListenerMismatchError,
  InstallationFieldError,
  object,
  type ConfigurationRecord,
} from "./installation-fields.ts";

const routingPath = "drivers.compute.configuration.gatewayRouting";
const port = Type.Integer({ minimum: 1, maximum: 65535 });
const name = Type.String({ minLength: 1 });

// Helm must resolve even the values that are optional outside Helm. Compute validates
// the actual routing rules, including each domain, through its normal Driver schema.
const chartInput = Type.Union([
  Type.Object({ enabled: Type.Literal(false) }, { additionalProperties: false }),
  Type.Object(
    {
      enabled: Type.Literal(true),
      tenantGatewayPort: port,
      gatewayName: name,
      gatewayNamespace: name,
      envoyNamespace: name,
      hostname: Type.Optional(name),
      endpointPort: port,
      envoyHttpsTargetPort: port,
      public: Type.Object(
        { domains: Type.Array(Type.Unknown()), externalPort: port },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);

function parseChartInput(encoded: string) {
  let input: unknown;
  try {
    input = JSON.parse(encoded);
  } catch {
    // Never log the submitted JSON.
  }
  if (!Check(chartInput, input)) {
    throw new ChartListenerMismatchError(
      "OCC_CHART_GATEWAY_ROUTING must contain the routing settings rendered by the current Helm chart.",
      routingPath,
    );
  }
  if (!input.enabled) {
    return input;
  }
  // Other Compute Drivers can coexist with a private chart Gateway. Validate its
  // identity even when the bundled Kubernetes Driver will not consume it.
  if (
    input.gatewayName.length > 63 ||
    !isKubernetesResourceName(input.gatewayName) ||
    !isKubernetesNamespaceName(input.gatewayNamespace) ||
    !isKubernetesNamespaceName(input.envoyNamespace)
  ) {
    throw new ChartListenerMismatchError(
      "OCC_CHART_GATEWAY_ROUTING requires valid Gateway and namespace names.",
      routingPath,
    );
  }
  // Helm requests DNS SANs only. An external Gateway can instead have an IP SAN.
  if (
    input.hostname &&
    (input.hostname.length > 253 ||
      !input.hostname.split(".").every(isKubernetesNamespaceName) ||
      /(^|\.)(?:0x[0-9a-f]*|[0-9]+)$/.test(input.hostname))
  ) {
    throw new ChartListenerMismatchError(
      "Helm gatewayRouting.private.hostname must be a DNS name covered by the private certificate.",
      routingPath,
    );
  }
  return input;
}

export function effectiveComputeSelection(
  selection: ConfigurationRecord,
  kubernetes: boolean,
  encoded: string | undefined,
): ConfigurationRecord {
  const configuration = object(selection.configuration, "drivers.compute.configuration");
  if (encoded === undefined) {
    const routing = asRecord(configuration.gatewayRouting);
    if (kubernetes && routing && Object.hasOwn(routing, "sandbox")) {
      throw new InstallationFieldError([
        {
          path: "/drivers/compute/configuration/gatewayRouting/sandbox",
          code: "UNKNOWN_FIELD",
          message: `Replace ${routingPath}.sandbox with gatewayRouting.public.domains and gatewayRouting.public.externalPort.`,
        },
      ]);
    }
    return selection;
  }
  if (Object.hasOwn(configuration, "gatewayRouting")) {
    throw new ChartListenerMismatchError(
      `Remove the entire ${routingPath} block from the Installation. Configure gatewayRouting in Helm, including when disabled.`,
      routingPath,
    );
  }
  const chart = parseChartInput(encoded);
  if (!chart.enabled) {
    return selection;
  }
  if (!kubernetes) {
    if (chart.public.domains.length > 0) {
      throw new ChartListenerMismatchError(
        "Helm gatewayRouting.public.domains requires the bundled Kubernetes Compute Driver.",
        "drivers.compute",
      );
    }
    return selection;
  }
  const { enabled: _enabled, tenantGatewayPort, ...gatewayRouting } = chart;
  if (asRecord(configuration.network)?.gatewayPort !== tenantGatewayPort) {
    throw new ChartListenerMismatchError(
      "drivers.compute.configuration.network.gatewayPort must match Helm gatewayRouting.tenantGatewayPort.",
      "drivers.compute.configuration.network.gatewayPort",
    );
  }
  // Keep the mounted Installation snapshot unchanged. Validation and inspection must
  // see the same selection as the Driver, including automatic Service DNS omission.
  return { ...selection, configuration: { ...configuration, gatewayRouting } };
}

export function requirePublicOriginIsolation(
  routing: KubernetesGatewayRoutingOptions | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  const domains = routing?.public?.domains;
  if (!domains?.length) {
    return;
  }
  const invalid = (message: string) =>
    new InstallationFieldError([
      {
        path: "/drivers/compute/configuration/gatewayRouting/public/domains",
        code: "INVALID_VALUE",
        message,
      },
    ]);
  const baseURL = environment.OCC_AUTH_BASE_URL ?? "";
  const admin = environment.OCC_AGENT_NATIVE_ADMIN_DOMAIN;
  const mode = environment.OCC_AGENT_NATIVE_ADMIN_SESSION_MODE ?? "shared-cookie";
  if (mode !== "shared-cookie" && mode !== "host-only-exchange") {
    throw invalid(
      "OCC_AGENT_NATIVE_ADMIN_SESSION_MODE must be shared-cookie or host-only-exchange.",
    );
  }
  let cookieDomain: string;
  try {
    cookieDomain = deriveSharedCookieDomain(baseURL, admin);
  } catch {
    throw invalid(
      "Public Gateway routing requires OCC_AUTH_BASE_URL and OCC_AGENT_NATIVE_ADMIN_DOMAIN with a valid shared DNS domain on the API, worker and Installation check.",
    );
  }
  for (const { hostname, purpose } of domains) {
    const preview = purpose === "sandbox";
    const domain = preview ? hostname.slice(2) : hostname;
    if (mode === "host-only-exchange") {
      if (preview) {
        throw invalid("Sandbox previews are unavailable with host-only-exchange.");
      }
      if (
        domain === normalizeSharedCookieDomain(new URL(baseURL).hostname) ||
        hostnameMatchesSharedCookieDomain(domain, normalizeSharedCookieDomain(admin)!)
      ) {
        throw invalid("Public Gateway domains must exclude Console and native admin hosts.");
      }
    } else if (
      hostnameMatchesSharedCookieDomain(domain, cookieDomain) ||
      (preview && hostnameMatchesSharedCookieDomain(cookieDomain, domain))
    ) {
      throw invalid(
        "Public Gateway domains must stay outside the shared session cookie domain. A preview suffix cannot contain that domain.",
      );
    }
  }
}
