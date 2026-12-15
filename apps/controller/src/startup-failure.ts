import { configurationLogDetails } from "./logging.ts";
import { ConfigurationValidationError } from "@openclaw-enterprise/contracts";
import {
  CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE,
  PostgresCertificateRejectedError,
  SecretBackendMissingError,
} from "@openclaw-enterprise/occ";
import { KubernetesApiUnavailableError } from "./drivers/kubernetes/client.ts";
import {
  ChartListenerMismatchError,
  InstallationFieldError,
} from "./composition/installation-fields.ts";

export class MissingTokenServiceMarkerError extends SecretBackendMissingError {}

export class MissingInstallationNetworkPolicyCeilingError extends Error {}

/**
 * Log fields for a startup failure caused by a missing, unreachable or untrusted dependency,
 * naming the dependency class in `code`. A Kubernetes API failure adds its address in
 * `host` and `port`; a refused database certificate adds only the TLS error code in
 * `reason`, never the certificate or the connection URL.
 */
export function startupDependencyFailure(
  error: unknown,
):
  | { readonly code: string; readonly host: string; readonly port: number }
  | { readonly code: string; readonly reason: string }
  | undefined {
  if (error instanceof MissingTokenServiceMarkerError) {
    return {
      code: "TOKEN_SERVICE_STORE_MARKER_MISSING",
      reason: "Check API startup and confirm the Worker reads the same Secret store.",
    };
  }
  if (error instanceof MissingInstallationNetworkPolicyCeilingError) {
    return {
      code: "INSTALLATION_NETWORK_POLICY_CEILING_MISSING",
      reason: "Check API startup and confirm the Worker reads the same database.",
    };
  }
  if (error instanceof KubernetesApiUnavailableError) {
    return { code: "KUBERNETES_API_UNAVAILABLE", host: error.host, port: error.port };
  }
  if (error instanceof PostgresCertificateRejectedError) {
    return { code: "DATABASE_TLS_CERTIFICATE_INVALID", reason: error.reason };
  }
  return undefined;
}

/**
 * Log fields for an Installation listener the chart cannot reach: the code and one detail
 * whose message names the Installation and Helm settings and values (ports, a bind host, a
 * flag or the chart's fixed mount path; never a configured file path or secret).
 */
export function startupListenerFailure(error: unknown) {
  return error instanceof ChartListenerMismatchError
    ? {
        code: error.code,
        details: [{ path: error.path, code: "INVALID_VALUE" as const, message: error.message }],
      }
    : undefined;
}

/**
 * Shared configuration failures contain only bounded, schema-owned diagnostics. Installation
 * field refusals (an authority block, finding 2216) use the same code and detail shape.
 */
export function startupConfigurationFailure(error: unknown) {
  return error instanceof ConfigurationValidationError
    ? { code: "DRIVER_CONFIGURATION_INVALID", details: error.error.details }
    : error instanceof InstallationFieldError
      ? { code: "DRIVER_CONFIGURATION_INVALID", details: error.details }
      : undefined;
}

/** One-line operator diagnostics, with the same safe fields as API and worker logs. */
export function formatStartupConfigurationFailure(error: unknown): string | undefined {
  const failure = startupConfigurationFailure(error);
  return failure === undefined
    ? undefined
    : `${failure.code}: ${JSON.stringify(configurationLogDetails(failure.details))}`;
}

export function installationSettingFailureCode(message: string): string | undefined {
  // A staged revision records another Credential Proxy than the selection.
  if (message === CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE) {
    return "CREDENTIAL_PROXY_SELECTION_CONFLICT";
  }
  if (
    /observability\.url (?:IPv4 host must be four decimal octets|must not contain user info|must not contain a tab|must be an absolute HTTP)/.test(
      message,
    )
  ) {
    return "OBSERVABILITY_URL_INVALID";
  }
  if (
    /(?:Gateway|Agent) image (?:must use an immutable SHA-256 digest|repository path must be lowercase|must be a container image reference Kubernetes can pull)/.test(
      message,
    )
  ) {
    return "RUNTIME_IMAGE_INVALID";
  }
  return undefined;
}
