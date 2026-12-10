import type { ScimConfigurationStatus } from "@openclaw-enterprise/contracts";
import { fixtureError, fixtureResponse } from "./preview-rules.mts";

const initialOperations = {
  unconfigured: null,
  enabled: "issue",
  groups: "groups.enable",
  disabled: "disable",
  revoked: "revoke",
  missing_source: null,
  missing_oidc: null,
  named_oidc_unsupported: null,
  named_oidc_enabled: "issue",
  missing_recovery: null,
  provider_mismatch: "issue",
} as const;

export interface ScimFixtureScenario {
  scimState?: keyof typeof initialOperations;
}

function initialStatus(selected: keyof typeof initialOperations): ScimConfigurationStatus {
  const lastOperation = initialOperations[selected];
  const configured = lastOperation !== null;
  const unavailableReason =
    selected === "named_oidc_enabled"
      ? "named_oidc_unsupported"
      : selected === "missing_source" ||
          selected === "missing_oidc" ||
          selected === "named_oidc_unsupported" ||
          selected === "missing_recovery" ||
          selected === "provider_mismatch"
        ? selected
        : null;
  const enabled = configured && selected !== "disabled";
  const active = enabled && selected !== "revoked";
  return {
    configured,
    enabled,
    lastOperation,
    version: !configured ? 0 : lastOperation === "issue" ? 2 : 3,
    sourceId: configured ? "directory-example" : null,
    providerId: configured ? "oidc:" + "a".repeat(64) : null,
    baseUrl: "https://control.example.test/scim/v2",
    oidc:
      selected === "missing_oidc" ||
      selected === "named_oidc_unsupported" ||
      selected === "named_oidc_enabled"
        ? null
        : {
            displayName: "Example identity provider",
            issuer: "https://idp.example.test",
            clientId: "console-directory-client",
            enrollment: {
              createAccount: selected === "enabled",
              assignGroups: selected === "enabled",
            },
          },
    token: { active, generation: !configured ? 0 : active ? 1 : 2 },
    capabilities: { users: true, groups: selected === "groups" },
    availability:
      unavailableReason !== null
        ? { available: false, reason: unavailableReason }
        : { available: true },
  };
}

export function createScimFixture(scenario: ScimFixtureScenario) {
  let status = initialStatus(scenario.scimState ?? "unconfigured");
  return (path: string, method: string, body: unknown): Response | null => {
    if (!path.startsWith("/api/auth/scim")) {
      return null;
    }
    if (path === "/api/auth/scim" && method === "GET") {
      return fixtureResponse(structuredClone(status));
    }
    if (method !== "POST") {
      return fixtureError(405, "METHOD_NOT_ALLOWED");
    }
    if (
      body === null ||
      typeof body !== "object" ||
      Object.keys(body).length !== 2 ||
      !("expectedSourceId" in body) ||
      !(body.expectedSourceId === null || typeof body.expectedSourceId === "string") ||
      !("expectedVersion" in body) ||
      !Number.isSafeInteger(body.expectedVersion)
    ) {
      return fixtureError(400, "INVALID_REQUEST");
    }
    if (body.expectedSourceId !== status.sourceId || body.expectedVersion !== status.version) {
      return fixtureError(409, "RESOURCE_CONFLICT");
    }
    let bearer: string | undefined;
    if (path === "/api/auth/scim/enable" && !status.enabled) {
      if (!status.availability.available) {
        return fixtureError(409, "RESOURCE_CONFLICT");
      }
      status.configured = true;
      status.enabled = true;
      status.lastOperation = "enable";
      status.sourceId = "directory-example";
      status.providerId = "oidc:" + "a".repeat(64);
    } else if (path === "/api/auth/scim/disable" && status.enabled) {
      status.enabled = false;
      status.capabilities.groups = false;
      status.lastOperation = "disable";
      if (status.token.active) {
        status.token.active = false;
        status.token.generation += 1;
      }
    } else if (
      path === "/api/auth/scim/groups/enable" &&
      status.enabled &&
      !status.capabilities.groups &&
      status.availability.available
    ) {
      status.capabilities.groups = true;
      status.lastOperation = "groups.enable";
    } else if (path === "/api/auth/scim/groups/disable" && status.capabilities.groups) {
      status.capabilities.groups = false;
      status.lastOperation = "groups.disable";
    } else if (
      path === "/api/auth/scim/token/issue" &&
      status.enabled &&
      !status.token.active &&
      status.availability.available
    ) {
      status.token.active = true;
      status.token.generation += 1;
      status.lastOperation = "issue";
      bearer = String.fromCharCode(65 + (status.token.generation % 26)).repeat(43);
    } else if (
      path === "/api/auth/scim/token/rotate" &&
      status.token.active &&
      status.availability.available
    ) {
      status.token.generation += 1;
      status.lastOperation = "rotate";
      bearer = String.fromCharCode(65 + (status.token.generation % 26)).repeat(43);
    } else if (path === "/api/auth/scim/token/revoke" && status.token.active) {
      status.token.active = false;
      status.token.generation += 1;
      status.lastOperation = "revoke";
    } else {
      return fixtureError(409, "RESOURCE_CONFLICT");
    }
    status.version += 1;
    const result = fixtureResponse({
      status: structuredClone(status),
      ...(bearer ? { bearer } : {}),
    });
    // The mutation returns the disabled directory. Subsequent reads have no selected source.
    if (scenario.scimState === "named_oidc_enabled" && !status.enabled) {
      status = initialStatus("named_oidc_unsupported");
    }
    return result;
  };
}
