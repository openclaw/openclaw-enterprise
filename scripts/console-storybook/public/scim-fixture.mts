import type { ScimConfigurationStatus } from "@openclaw-enterprise/contracts";
import { fixtureError, fixtureResponse } from "./preview-rules.mts";

export interface ScimFixtureScenario {
  scimState?:
    | "unconfigured"
    | "enabled"
    | "groups"
    | "disabled"
    | "revoked"
    | "missing_source"
    | "missing_oidc"
    | "missing_recovery"
    | "provider_mismatch"
    | "mode_mismatch";
}

export function createScimFixture(scenario: ScimFixtureScenario) {
  const selected = scenario.scimState ?? "unconfigured";
  const configured = [
    "enabled",
    "groups",
    "disabled",
    "revoked",
    "provider_mismatch",
    "mode_mismatch",
  ].includes(selected);
  const unavailable = [
    "missing_source",
    "missing_oidc",
    "missing_recovery",
    "provider_mismatch",
    "mode_mismatch",
  ].includes(selected);
  const enabled = configured && selected !== "disabled";
  const active = enabled && selected !== "revoked";
  const status: ScimConfigurationStatus = {
    configured,
    enabled,
    enrollmentBlocked: configured,
    lastOperation: !configured
      ? null
      : active && selected !== "groups"
        ? "issue"
        : selected === "groups"
          ? "groups.enable"
          : selected === "revoked"
            ? "revoke"
            : "disable",
    version: !configured ? 0 : active && selected !== "groups" ? 2 : 3,
    sourceId: configured ? "directory-example" : null,
    providerId: configured ? "oidc:" + "a".repeat(64) : null,
    baseUrl: "https://control.example.test/scim/v2",
    oidc:
      selected === "missing_oidc"
        ? null
        : {
            displayName: "Example identity provider",
            issuer: "https://idp.example.test",
            clientId: "console-directory-client",
          },
    token: { active, generation: !configured ? 0 : active ? 1 : 2 },
    capabilities: { users: true, groups: selected === "groups" },
    availability: unavailable
      ? {
          available: false,
          reason: selected as
            | "missing_source"
            | "missing_oidc"
            | "missing_recovery"
            | "provider_mismatch"
            | "mode_mismatch",
        }
      : { available: true },
  };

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
      Object.keys(body).length !== 1 ||
      !("expectedVersion" in body) ||
      !Number.isSafeInteger(body.expectedVersion)
    ) {
      return fixtureError(400, "INVALID_REQUEST");
    }
    if (body.expectedVersion !== status.version) {
      return fixtureError(409, "RESOURCE_CONFLICT");
    }
    let bearer: string | undefined;
    if (path === "/api/auth/scim/enable" && !status.enabled) {
      if (!status.availability.available) {
        return fixtureError(409, "RESOURCE_CONFLICT");
      }
      status.configured = true;
      status.enabled = true;
      status.enrollmentBlocked = true;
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
      path === "/api/auth/scim/enrollment/restore" &&
      !status.enabled &&
      status.enrollmentBlocked &&
      status.availability.available
    ) {
      status.enrollmentBlocked = false;
      status.lastOperation = "enrollment.restore";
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
    return fixtureResponse({ status: structuredClone(status), ...(bearer ? { bearer } : {}) });
  };
}
