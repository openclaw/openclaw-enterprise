import { immutableCopy } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { HarnessAuthBindingSchema } from "./api/common.ts";
import { SOURCE_PROVIDER_PRESET_CONFIG_KEY } from "./model-providers.ts";
import type {
  CredentialSource,
  HarnessAuthBinding,
  HarnessAuthSnapshot,
  RevisionHarnessDescriptor,
  ServiceAccountReference,
} from "./index.ts";

/** The model Source delivered to the shared Gateway Pod in embedded OpenClaw. */
export function embeddedModelSourceAuth(
  harness: Pick<RevisionHarnessDescriptor, "id" | "mode"> | undefined,
  auth: HarnessAuthSnapshot | undefined,
):
  | Extract<
      HarnessAuthSnapshot,
      { readonly method: "credential_source"; readonly tokenServiceInstanceId: string }
    >
  | undefined {
  return harness?.id === "openclaw" &&
    harness.mode === "embedded" &&
    auth?.method === "credential_source" &&
    auth.tokenServiceInstanceId !== undefined &&
    auth.startup === undefined
    ? auth
    : undefined;
}

/** Startup credentials go to the shared Embedded Pod or the Dedicated Harness reader. */
export function startupModelSourceAuth(
  harness: Pick<RevisionHarnessDescriptor, "id" | "mode"> | undefined,
  auth: HarnessAuthSnapshot | undefined,
) {
  if (
    harness?.id === "codex" &&
    harness.mode === "dedicated" &&
    auth?.method === "credential_source" &&
    auth.tokenServiceInstanceId !== undefined &&
    auth.startup
  ) {
    return auth;
  }
  return embeddedModelSourceAuth(harness, auth);
}

/** Recheck the Source presentation when a Worker resumes an admitted deployment. */
export function startupCodexLogin(source: CredentialSource, delivery: "direct" | "interceptor") {
  if (source.type !== "static" || source.connectionTemplateId !== undefined) {
    return undefined;
  }
  const preset = source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY];
  // A managed stock grant must never turn into the older launcher on removal.
  if (delivery === "interceptor" && preset !== undefined) {
    return undefined;
  }
  return preset === "codex-pat" ? "codex_pat" : "api_key";
}

export function isServiceAccountHarnessAuth<T extends HarnessAuthBinding | null | undefined>(
  auth: T,
): auth is Extract<T, { readonly source: ServiceAccountReference }> {
  return auth?.method === "codex_pat" && auth.source.kind === "service_account";
}

/** Use the public binding grammar for every intent entry point. */
export function normalizeHarnessAuthBinding(input: unknown): HarnessAuthBinding | null {
  if (input === null) {
    return null;
  }
  if (!Check(HarnessAuthBindingSchema, input)) {
    throw new Error("Harness authentication requires one supported exact source binding.");
  }
  return immutableCopy(input as HarnessAuthBinding);
}

/** Public intent excludes private admission and delivery metadata. */
export function harnessAuthBindingFromSnapshot(snapshot: HarnessAuthSnapshot): HarnessAuthBinding {
  if (isServiceAccountHarnessAuth(snapshot)) {
    return { method: snapshot.method, source: snapshot.source };
  }
  if (snapshot.method === "credential_source") {
    return { method: snapshot.method, sourceId: snapshot.sourceId };
  }
  return { method: snapshot.method };
}
