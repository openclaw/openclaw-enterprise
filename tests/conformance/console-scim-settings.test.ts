import assert from "node:assert/strict";
import test from "node:test";
import type { ScimConfigurationStatus } from "@openclaw-enterprise/contracts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

const { reconcile } = await importConsoleModule("scim-settings.mjs");

const activeNamedOidcStatus: ScimConfigurationStatus = {
  configured: true,
  enabled: true,
  version: 2,
  lastOperation: "enable",
  sourceId: "okta",
  providerId: "oidc",
  baseUrl: "https://occ.example.test/scim/v2",
  capabilities: { users: true, groups: true },
  token: { active: true, generation: 1 },
  availability: { available: false, reason: "named_oidc_unsupported" },
  oidc: null,
};

const disabledUnselectedStatus: ScimConfigurationStatus = {
  configured: false,
  enabled: false,
  version: 0,
  lastOperation: null,
  sourceId: null,
  providerId: null,
  baseUrl: "https://occ.example.test/scim/v2",
  capabilities: { users: true, groups: false },
  token: { active: false, generation: 0 },
  availability: { available: false, reason: "named_oidc_unsupported" },
  oidc: null,
};

test("an interrupted disable cannot be confirmed from a missing directory", () => {
  const notice = reconcile(disabledUnselectedStatus, activeNamedOidcStatus, "disable", undefined);
  assert.equal(notice.tone, "warning");
  assert.match(notice.text, /could not confirm/i);
});

test("a stale action shows the replacement directory even when its version matches", () => {
  const replacement = { ...activeNamedOidcStatus, sourceId: "other-directory" };
  const notice = reconcile(replacement, activeNamedOidcStatus, "disable", 409);
  assert.equal(notice.tone, "warning");
  assert.match(notice.text, /configuration changed/i);
});

test("a newly selected directory can have no configuration yet", () => {
  const fresh = { ...disabledUnselectedStatus, availability: { available: true } } as const;
  assert.equal(reconcile(fresh, activeNamedOidcStatus, "disable", 409).tone, "warning");
});

test("a rejected disable cannot claim another administrator’s successful change", () => {
  const disabled = {
    ...activeNamedOidcStatus,
    version: 3,
    lastOperation: "disable",
    enabled: false,
    capabilities: { users: true, groups: false },
    token: { active: false, generation: 2 },
  } as const;
  assert.equal(reconcile(disabled, activeNamedOidcStatus, "disable", 403).tone, "warning");
  assert.equal(reconcile(disabled, activeNamedOidcStatus, "disable", undefined).tone, "success");
});

test("reconcile recovers with a conflict warning when another admin disables an unselected SCIM source first", () => {
  for (const operation of ["disable", "revoke", "groups.disable"] as const) {
    assert.deepEqual(reconcile(disabledUnselectedStatus, activeNamedOidcStatus, operation, 409), {
      tone: "warning",
      text: "SCIM configuration changed. Review the latest status before trying again.",
    });
  }
});

test("reconcile recovers with an unconfirmed warning for 403 or interrupted non-disable mutations after disablement", () => {
  assert.deepEqual(reconcile(disabledUnselectedStatus, activeNamedOidcStatus, "disable", 403), {
    tone: "warning",
    text: "Could not confirm the change. Review the latest status before issuing another request.",
  });
  assert.deepEqual(
    reconcile(disabledUnselectedStatus, activeNamedOidcStatus, "revoke", undefined),
    {
      tone: "warning",
      text: "Could not confirm the change. Review the latest status before issuing another request.",
    },
  );
});

test("reconcile still rejects unexpected version rollback for provider_mismatch", () => {
  const mismatchStatus: ScimConfigurationStatus = {
    ...disabledUnselectedStatus,
    availability: { available: false, reason: "provider_mismatch" },
  };
  assert.throws(
    () => reconcile(mismatchStatus, activeNamedOidcStatus, "disable", 409),
    /Could not verify the SCIM configuration history/,
  );
});
