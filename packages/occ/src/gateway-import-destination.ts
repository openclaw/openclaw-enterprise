import { createHash } from "node:crypto";
import {
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type ComputeImportPreviewTarget,
  type CredentialSource,
  type DriverRegistrationRef,
} from "@openclaw-enterprise/contracts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import { canonicalProvisioningJson } from "./agent-provisioning.ts";
import { ResourceStateConflictError } from "./errors.ts";

type DestinationBinding = Pick<ComputeImportPreviewTarget, "sandbox" | "sourceBindingDigest">;

function isGatewayImportSource(
  source: Readonly<CredentialSource>,
): source is Readonly<Extract<CredentialSource, { type: "static" }>> {
  return (
    source.type === "static" &&
    source.connectionTemplateId === undefined &&
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] === "openai"
  );
}

export function requireGatewayImportSource(source: Readonly<CredentialSource>) {
  if (!isGatewayImportSource(source)) {
    throw new ResourceStateConflictError(
      "Gateway import requires a ready static Source with the OpenAI provider preset.",
    );
  }
  return source;
}

export function gatewayImportDestinationBinding(
  namespaceId: string,
  source: ReturnType<typeof requireGatewayImportSource>,
  sandbox: DestinationBinding["sandbox"],
): DestinationBinding {
  const metadata = {
    sourceId: source.id,
    namespaceId,
    type: source.type,
    createdAt: source.createdAt,
    tokenServiceInstanceId: source.tokenServiceInstanceId,
    config: source.config,
    backendRef: source.backendRef,
  };
  return {
    sandbox: { id: sandbox.id, implementation: sandbox.implementation },
    sourceBindingDigest: createHash("sha256")
      .update(canonicalProvisioningJson(metadata))
      .digest("hex"),
  };
}

/** OCC binds its selected owner independently of the target carried by Compute. */
export function gatewayImportDestinationDigest(
  { sandbox: { id, implementation }, sourceBindingDigest }: DestinationBinding,
  registration: Readonly<DriverRegistrationRef>,
) {
  const pins = {
    sandbox: { id, implementation },
    registration: {
      id: registration.id,
      implementation: registration.implementation,
      configurationId: registration.configurationId,
    },
    sourceBindingDigest,
  };
  return createHash("sha256").update(canonicalProvisioningJson(pins)).digest("hex");
}

export async function consumedGatewayDestinationMatches(
  view: PlatformReadView,
  namespaceId: string,
  workId: string,
  source: Readonly<CredentialSource>,
  sandbox: DestinationBinding["sandbox"] | undefined,
  registration: Readonly<DriverRegistrationRef> | undefined,
): Promise<boolean> {
  if (
    !sandbox ||
    !registration ||
    source.namespaceId !== namespaceId ||
    source.state !== "ready" ||
    !isGatewayImportSource(source)
  ) {
    return false;
  }
  const reviewed = await view.provisioning.findConsumedGatewayImportDigest(
    namespaceId,
    workId,
    source.id,
  );
  return (
    reviewed !== undefined &&
    reviewed ===
      gatewayImportDestinationDigest(
        gatewayImportDestinationBinding(namespaceId, source, sandbox),
        registration,
      )
  );
}
