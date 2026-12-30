import { createHash } from "node:crypto";
import {
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type ComputeImportPreviewTarget,
  type CredentialSource,
  type DriverRegistrationRef,
} from "@openclaw-enterprise/contracts";
import { canonicalProvisioningJson } from "./agent-provisioning.ts";
import { ResourceStateConflictError } from "./errors.ts";

type DestinationBinding = Pick<ComputeImportPreviewTarget, "sandbox" | "sourceBindingDigest">;

export function requireGatewayImportSource(source: Readonly<CredentialSource>) {
  if (
    source.type !== "static" ||
    source.connectionTemplateId !== undefined ||
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] !== "openai"
  ) {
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
