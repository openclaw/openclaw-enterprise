import { isDeepStrictEqual } from "node:util";
import {
  ANY_EXECUTABLE,
  inferenceKeyDestination,
  resolveInferenceGrant,
  type AgentRevision,
  type CredentialProxyDriver,
  type CredentialSourceReference,
  type DeploymentCredentialBinding,
  type InferenceCredentialSource,
  type SandboxDriver,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import type { ModelCredentialPreset } from "./agent-deployment-admission.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import { validEnrollment } from "./inference-receipts.ts";

export type CredentialRevision = Pick<
  AgentRevision,
  | "namespaceId"
  | "executionAdmission"
  | "credentialDeployment"
  | "harnessAuth"
  | "credentialSources"
  | "plugins"
  | "egressPlan"
  | "harness"
  | "sandboxDriverId"
  | "sandboxPolicy"
  | "networkProxy"
  | "secretBindings"
  | "repositoryCredentials"
>;

type Destination = Omit<ModelCredentialPreset["destinations"][number], "presentation">;

export function modelRoute({ host, port, method, path }: Destination) {
  return {
    host,
    ports: [{ from: port, to: port }],
    requestPolicy: { type: "http" as const, method, path },
  };
}

export function modelBinding(
  sourceRef: CredentialSourceReference,
  preset: ModelCredentialPreset,
): DeploymentCredentialBinding {
  return {
    bindingRef: "model",
    sourceRef,
    consumer: { kind: "model", providerId: preset.providerId },
    projection: preset.projection,
  };
}

export function inferencePreset(destination: Destination) {
  return {
    providerId: "codex",
    provider: {
      protocol: "openai-responses" as const,
      baseUrl: "https://" + destination.host + destination.path.slice(0, -"/responses".length),
      supportsStandaloneWebSearch: false,
    },
    destinations: [{ ...destination, presentation: { header: "authorization" } }],
    projection: { environment: "OPENAI_API_KEY" },
  };
}

/** A qualified native path must enforce the original object identities, HTTPS and hard expiry. */
export type QualifyInferenceSource = (
  source: Readonly<InferenceCredentialSource>,
  owners: {
    sandbox: SandboxDriver;
    proxy: CredentialProxyDriver;
    tokenService: TokenServiceDriver;
  },
) => boolean;

export async function inferenceSourceApproved(
  state: Pick<PlatformReadView, "connectionTemplates" | "credentialClients">,
  source: Readonly<InferenceCredentialSource>,
) {
  const { enrollment, grant } = source;
  if (
    source.ownerCapability !== "token_service" ||
    source.state !== "ready" ||
    "consent" in source ||
    source.backendRef !== undefined ||
    !enrollment?.firstMint ||
    !validEnrollment(enrollment) ||
    grant?.templateVersion !== 1 ||
    source.namespaceId !== grant.namespaceId ||
    source.connectionTemplateId !== grant.templateId ||
    source.credentialClientId !== grant.credentialClientId
  ) {
    return false;
  }
  const client = await state.credentialClients.find(source.credentialClientId);
  const template = await state.connectionTemplates.findInferenceConnectionTemplate(
    source.connectionTemplateId,
  );
  return (
    client?.tokenServiceInstanceId === source.tokenServiceInstanceId &&
    !!client.registrationRef &&
    !!client.backendRef &&
    !!template &&
    isDeepStrictEqual(grant, resolveInferenceGrant(grant, client, template))
  );
}

/** History checks internal consistency. Binding and launch also compare the live approved Source. */
export function inferenceRevisionMatches(
  revision: CredentialRevision,
  source?: Readonly<InferenceCredentialSource>,
) {
  const { harnessAuth: auth, harness, credentialDeployment: policy, namespaceId } = revision;
  if (
    auth.method !== "credential_source" ||
    auth.sourceType !== "oauth2-client-credentials" ||
    !auth.tokenServiceInstanceId ||
    !policy ||
    !harness.overrides ||
    revision.executionAdmission.mode !== "standalone" ||
    revision.executionAdmission.version !== 8 ||
    harness.mode !== "dedicated" ||
    harness.id !== "codex" ||
    Object.hasOwn(harness.overrides, "modelProvider") ||
    revision.egressPlan ||
    revision.repositoryCredentials ||
    Object.values(revision.plugins?.plugins ?? {}).some(({ enabled }) => enabled) ||
    revision.networkProxy?.credentialSourceId === auth.sourceId ||
    Object.values(revision.secretBindings ?? {}).some(({ source }) => source.id === auth.sourceId)
  ) {
    return false;
  }
  const { sourceId, tokenServiceInstanceId, sourceType } = auth;
  const identity = { sourceId, tokenServiceInstanceId, sourceType };
  const id = revision.credentialSources?.[0]?.connectionTemplate?.id;
  const baseUrl = asRecord(harness.configuration?.modelProvider)?.baseUrl;
  if (
    !id ||
    typeof baseUrl !== "string" ||
    !isDeepStrictEqual(auth, { method: "credential_source", ...identity }) ||
    !isDeepStrictEqual(revision.credentialSources, [
      { ...identity, connectionTemplate: { id, version: 1 } },
    ])
  ) {
    return false;
  }
  let destination: Destination;
  try {
    destination = inferenceKeyDestination(baseUrl, "openai-responses");
  } catch {
    return false;
  }
  if (
    source &&
    (source.id !== sourceId ||
      source.namespaceId !== namespaceId ||
      source.tokenServiceInstanceId !== tokenServiceInstanceId ||
      source.connectionTemplateId !== id ||
      !isDeepStrictEqual(source.grant.destination, destination))
  ) {
    return false;
  }
  const preset = inferencePreset(destination);
  const binding = modelBinding({ kind: "credential_source", namespaceId, id: sourceId }, preset);
  const request = { binary: ANY_EXECUTABLE, ...modelRoute(destination) };
  return (
    destination.port === 443 &&
    isDeepStrictEqual(harness.configuration, { modelProvider: preset.provider }) &&
    isDeepStrictEqual(policy.bindings, [binding]) &&
    isDeepStrictEqual(policy.networkAccessPolicy, { allowed: [request] }) &&
    isDeepStrictEqual(policy.injectionPolicies, [
      {
        bindingRef: binding.bindingRef,
        allowedRequests: [{ ...request, presentation: preset.destinations[0]!.presentation }],
      },
    ])
  );
}
