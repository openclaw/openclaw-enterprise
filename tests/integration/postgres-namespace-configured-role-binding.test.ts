import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import type { InstallationIAMConfiguration } from "../../packages/occ/src/index.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { injectJson } from "../helpers/inject-json.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";

const run = promisify(execFile);

function record(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
}

function responseData(response: { statusCode: number; body: string }, status: number) {
  assert.equal(response.statusCode, status, response.body);
  return record(JSON.parse(response.body)).data;
}

function stringField(value: unknown, field: string): string {
  const found = record(value)[field];
  if (typeof found === "string") {
    return found;
  }
  throw new TypeError(`expected ${field} to be a string`);
}

test(
  "a Namespace ServicePrincipal receives a configured Role through the real OCC API and CLI",
  { ...requiresPostgres, timeout: 120_000 },
  async (t) => {
    const roleName = `namespace-configuration-${randomUUID().slice(0, 8)}`;
    const roleId = `role_config_${roleName}`;
    const rolePermissions = [
      { action: "create", resourceKind: "configuration" },
      { action: "read", resourceKind: "configuration" },
    ] as const;
    const iamConfiguration: InstallationIAMConfiguration = {
      roles: [{ id: roleName, permissions: rolePermissions }],
      defaultUserGroups: [],
      roleBindings: [],
    };
    const appFixture = await createPostgresAgentApp(t, {
      label: "namespace-configured-role-binding",
      authSecret: "namespace-configured-role-binding-auth-secret-32-bytes",
      controllerOptions: { iamConfiguration },
    });
    const { app, controller, inject, pool, principal, state } = appFixture;
    const createdNamespaces: string[] = [];
    const serviceKeyIds: string[] = [];
    const configurationIds: string[] = [];
    let bindingId: string | undefined;
    let testFailed = false;
    let testFailure: unknown;
    try {
      // Seed one configured Role through the same repository method used by startup, without
      // reconciling configuration rows owned by other tests in the shared PostgreSQL database.
      await state.transact((unit) =>
        unit.iamPolicy.putConfiguredRole({
          id: roleId,
          name: roleName,
          permissions: rolePermissions,
        }),
      );

      for (const label of ["granted", "ungranted"]) {
        const created = await inject("POST", "/namespaces", {
          name: `role-binding-${label}-${randomUUID().slice(0, 8)}`,
        });
        const namespace = record(responseData(created, 201));
        const namespaceId = stringField(namespace, "id");
        createdNamespaces.push(namespaceId);
        await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
      }
      const [grantedNamespaceId, ungrantedNamespaceId] = createdNamespaces;
      assert.ok(grantedNamespaceId);
      assert.ok(ungrantedNamespaceId);

      async function createServicePrincipal(namespaceId: string): Promise<string> {
        const created = await inject(
          "POST",
          `/namespaces/${namespaceId}/iam/service-principals`,
          {},
        );
        return stringField(responseData(created, 201), "id");
      }

      async function issueServiceKey(namespaceId: string, servicePrincipalId: string) {
        return inject("POST", "/api/auth/service-keys", {
          name: `role-key-${randomUUID().slice(0, 8)}`,
          namespaceId,
          servicePrincipalId,
        });
      }

      const grantedPrincipalId = await createServicePrincipal(grantedNamespaceId);
      const ungrantedPrincipalId = await createServicePrincipal(ungrantedNamespaceId);
      // Issue keys before adding any grant so the same credentials prove that policy changes
      // take effect immediately for the exact ServicePrincipal and Namespace.
      const grantedKeyResponse = await issueServiceKey(grantedNamespaceId, grantedPrincipalId);
      const ungrantedKeyResponse = await issueServiceKey(
        ungrantedNamespaceId,
        ungrantedPrincipalId,
      );
      const grantedKeyData = record(responseData(grantedKeyResponse, 201));
      const ungrantedKeyData = record(responseData(ungrantedKeyResponse, 201));
      serviceKeyIds.push(stringField(grantedKeyData, "id"), stringField(ungrantedKeyData, "id"));
      const grantedKey = stringField(grantedKeyData, "key");
      const ungrantedKey = stringField(ungrantedKeyData, "key");
      const configurationInput = {
        kind: "agent",
        values: createHarnessConfiguration("openclaw", "gpt-4.1"),
      };
      const createConfiguration = (namespaceId: string, key: string) =>
        injectJson(app, "POST", `/namespaces/${namespaceId}/configurations`, {
          key,
          body: configurationInput,
        });

      const deniedBeforeGrant = await createConfiguration(grantedNamespaceId, grantedKey);
      assert.equal(deniedBeforeGrant.statusCode, 403, deniedBeforeGrant.body);

      const identities = await state.loadNativeIAMState(controller.installation.id);
      const administratorServicePrincipal = identities.identities.find(
        (identity) => identity.kind === "service_principal" && identity.namespaceId === undefined,
      );
      assert.ok(administratorServicePrincipal);
      const administratorKeyResponse = await inject("POST", "/api/auth/service-keys", {
        name: `role-admin-${randomUUID().slice(0, 8)}`,
        servicePrincipalId: administratorServicePrincipal.id,
      });
      const administratorKeyData = record(responseData(administratorKeyResponse, 201));
      serviceKeyIds.push(stringField(administratorKeyData, "id"));
      const administratorKeyDocument = administratorKeyResponse.body;

      const directory = await temporaryDirectory(t, "namespace-role-binding-cli-");
      const occCli = join(directory, "occ");
      const administratorKeyFile = join(directory, "administrator-service-key.json");
      const bindingFile = join(directory, "binding.json");
      await writeFile(administratorKeyFile, administratorKeyDocument, { mode: 0o600 });
      await writeFile(
        bindingFile,
        JSON.stringify({
          subjectKind: "identity",
          subjectId: grantedPrincipalId,
          roleId,
        }),
        { mode: 0o600 },
      );
      await run("go", ["build", "-trimpath", "-o", occCli, "./cmd/occ"], {
        cwd: process.cwd(),
      });

      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      assert.ok(address && typeof address !== "string");
      const env = {
        ...process.env,
        OCC_URL: `http://127.0.0.1:${address.port}`,
        OCC_SERVICE_KEY_FILE: administratorKeyFile,
        OCC_NAMESPACE: grantedNamespaceId,
      };
      const created = await run(
        occCli,
        ["iam", "access-binding", "create", "--file", bindingFile, "--output", "json"],
        { env },
      );
      const binding = record(JSON.parse(created.stdout));
      const createdBindingId = stringField(binding, "id");
      bindingId = createdBindingId;
      assert.equal(binding.namespaceId, grantedNamespaceId);
      assert.equal(binding.subjectId, grantedPrincipalId);
      assert.equal(binding.roleId, roleId);
      assert.equal(Object.hasOwn(binding, "resourceKind"), false);
      assert.equal(Object.hasOwn(binding, "resourceId"), false);

      const listed = await run(occCli, ["iam", "access-binding", "list", "--output", "json"], {
        env,
      });
      assert.deepEqual(JSON.parse(listed.stdout), [binding]);
      const shown = await run(
        occCli,
        ["iam", "access-binding", "get", createdBindingId, "--output", "json"],
        { env },
      );
      assert.deepEqual(JSON.parse(shown.stdout), binding);

      const createdConfiguration = await createConfiguration(grantedNamespaceId, grantedKey);
      const createdConfigurationData = record(responseData(createdConfiguration, 201));
      const configurationId = stringField(createdConfigurationData, "id");
      configurationIds.push(configurationId);
      // A resource created later by the administrator has no creator grant for this principal.
      const laterConfiguration = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/configurations`,
        configurationInput,
      );
      const laterConfigurationId = stringField(responseData(laterConfiguration, 201), "id");
      configurationIds.push(laterConfigurationId);
      const laterConfigurationPath = `/namespaces/${grantedNamespaceId}/configurations/${laterConfigurationId}`;
      const readLaterConfiguration = await injectJson(app, "GET", laterConfigurationPath, {
        key: grantedKey,
      });
      assert.equal(
        stringField(responseData(readLaterConfiguration, 200), "id"),
        laterConfigurationId,
      );

      const deniedUnselectedDelete = await injectJson(app, "DELETE", laterConfigurationPath, {
        key: grantedKey,
      });
      assert.equal(deniedUnselectedDelete.statusCode, 403, deniedUnselectedDelete.body);
      const deniedInOtherNamespace = await createConfiguration(ungrantedNamespaceId, grantedKey);
      assert.equal(deniedInOtherNamespace.statusCode, 403, deniedInOtherNamespace.body);
      const deniedForOtherPrincipal = await createConfiguration(ungrantedNamespaceId, ungrantedKey);
      assert.equal(deniedForOtherPrincipal.statusCode, 403, deniedForOtherPrincipal.body);

      // The HTTP key has its own Namespace fence. Inspect the stored policy separately so
      // that fence cannot hide an accidentally Installation-wide binding.
      const storedBinding = await state.read((unit) =>
        unit.iamPolicy.getAccessBinding(grantedNamespaceId, createdBindingId),
      );
      assert.equal(storedBinding?.namespaceId, grantedNamespaceId);

      const invalidSubjects = [principal.id, ungrantedPrincipalId, `spn_${randomUUID()}`];
      for (const subjectId of invalidSubjects) {
        const refused = await inject(
          "POST",
          `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
          { subjectKind: "identity", subjectId, roleId },
        );
        assert.equal(refused.statusCode, 400, refused.body);
      }
      const missingRole = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: grantedPrincipalId,
          roleId: `role_config_missing-${randomUUID()}`,
        },
      );
      assert.equal(missingRole.statusCode, 400, missingRole.body);
      const namespaceRoleResponse = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/iam/roles`,
        {
          name: `ns-reader-${randomUUID().slice(0, 8)}`,
          permissions: [{ action: "read", resourceKind: "configuration" }],
        },
      );
      const namespaceRoleId = stringField(responseData(namespaceRoleResponse, 201), "id");
      const refusedNamespaceRole = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: grantedPrincipalId,
          roleId: namespaceRoleId,
        },
      );
      assert.equal(refusedNamespaceRole.statusCode, 400, refusedNamespaceRole.body);
      const removedNamespaceRole = await inject(
        "DELETE",
        `/namespaces/${grantedNamespaceId}/iam/roles/${namespaceRoleId}`,
      );
      assert.equal(removedNamespaceRole.statusCode, 204, removedNamespaceRole.body);
      for (const target of [{ resourceKind: "configuration" }, { resourceId: configurationId }]) {
        const invalidTarget = await inject(
          "POST",
          `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
          { subjectKind: "identity", subjectId: grantedPrincipalId, roleId, ...target },
        );
        assert.equal(invalidTarget.statusCode, 400, invalidTarget.body);
      }

      const unsupportedDriver = new NativeIAMDriver(state, {
        id: `unsupported-namespace-binding-${randomUUID()}`,
      });
      // Optional Driver support must fail closed even though the Native Driver still supports
      // every existing exact-target and delete operation.
      Object.defineProperty(unsupportedDriver, "createNamespaceServicePrincipalRoleBinding", {
        value: undefined,
      });
      controller.registerDriver(unsupportedDriver);
      controller.selectDriver("iam", unsupportedDriver.id);
      const unsupported = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
        { subjectKind: "identity", subjectId: grantedPrincipalId, roleId },
      );
      assert.equal(unsupported.statusCode, 503, unsupported.body);
      const transactionlessDriver = new NativeIAMDriver(state, {
        id: `transactionless-namespace-binding-${randomUUID()}`,
      });
      // A Driver with the operation but no shared transaction must fail before persisting policy.
      Object.defineProperty(transactionlessDriver, "namespacePolicyTransaction", {
        value: undefined,
      });
      controller.registerDriver(transactionlessDriver);
      controller.selectDriver("iam", transactionlessDriver.id);
      const unsupportedTransaction = await inject(
        "POST",
        `/namespaces/${grantedNamespaceId}/iam/access-bindings`,
        { subjectKind: "identity", subjectId: grantedPrincipalId, roleId },
      );
      assert.equal(unsupportedTransaction.statusCode, 503, unsupportedTransaction.body);
      const listedAfterUnsupported = await run(
        occCli,
        ["iam", "access-binding", "list", "--output", "json"],
        { env },
      );
      assert.deepEqual(JSON.parse(listedAfterUnsupported.stdout), [binding]);
      controller.selectDriver("iam", unsupportedDriver.id);

      const removed = await run(
        occCli,
        ["iam", "access-binding", "delete", createdBindingId, "--output", "json"],
        { env },
      );
      assert.equal(record(JSON.parse(removed.stdout)).id, createdBindingId);
      bindingId = undefined;
      const deniedAfterRevoke = await createConfiguration(grantedNamespaceId, grantedKey);
      assert.equal(deniedAfterRevoke.statusCode, 403, deniedAfterRevoke.body);
      const deniedLaterRead = await injectJson(app, "GET", laterConfigurationPath, {
        key: grantedKey,
      });
      assert.equal(deniedLaterRead.statusCode, 403, deniedLaterRead.body);

      const events = await pool.query(
        `SELECT actor_id, action, namespace_id, resource_kind, resource_id, outcome
       FROM occ.audit_events
       WHERE action IN ('openclaw.iam.access_bindings.create', 'openclaw.iam.access_bindings.delete')
         AND details->>'bindingId' = $1
       ORDER BY action`,
        [createdBindingId],
      );
      assert.deepEqual(events.rows, [
        {
          actor_id: administratorServicePrincipal.id,
          action: "openclaw.iam.access_bindings.create",
          namespace_id: grantedNamespaceId,
          resource_kind: "namespace",
          resource_id: grantedNamespaceId,
          outcome: "success",
        },
        {
          actor_id: administratorServicePrincipal.id,
          action: "openclaw.iam.access_bindings.delete",
          namespace_id: grantedNamespaceId,
          resource_kind: "namespace",
          resource_id: grantedNamespaceId,
          outcome: "success",
        },
      ]);

      const remaining = await state.read((unit) =>
        unit.iamPolicy.getAccessBinding(grantedNamespaceId, createdBindingId),
      );
      assert.equal(remaining, undefined);
    } catch (error) {
      testFailed = true;
      testFailure = error;
    }

    const cleanupErrors: unknown[] = [];
    const attemptCleanup = async (cleanup: () => Promise<void>) => {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    };
    const pendingBindingId = bindingId;
    const grantNamespaceId = createdNamespaces[0];
    if (pendingBindingId !== undefined && grantNamespaceId !== undefined) {
      await attemptCleanup(async () => {
        const deleted = await inject(
          "DELETE",
          `/namespaces/${grantNamespaceId}/iam/access-bindings/${pendingBindingId}`,
        );
        assert.equal(deleted.statusCode, 204, deleted.body);
      });
    }
    for (const keyId of serviceKeyIds) {
      await attemptCleanup(async () => {
        const revoked = await inject("DELETE", `/api/auth/service-keys/${keyId}`);
        assert.equal(revoked.statusCode, 200, revoked.body);
      });
    }
    for (const configurationId of configurationIds) {
      if (grantNamespaceId === undefined) {
        break;
      }
      await attemptCleanup(async () => {
        const deleted = await inject(
          "DELETE",
          `/namespaces/${grantNamespaceId}/configurations/${configurationId}`,
        );
        assert.equal(deleted.statusCode, 204, deleted.body);
      });
    }
    for (const namespaceId of createdNamespaces) {
      await attemptCleanup(async () => {
        const deleting = await inject("DELETE", `/namespaces/${namespaceId}`);
        if (deleting.statusCode === 202) {
          await controller.handleNamespaceLifecycle(principal.id, namespaceId, "deleted");
          return;
        }
        assert.equal(deleting.statusCode, 404, deleting.body);
      });
    }
    await attemptCleanup(async () => {
      await state.transact((unit) => unit.iamPolicy.deleteConfiguredRole(roleId));
    });

    if (cleanupErrors.length > 0) {
      if (testFailed) {
        throw new AggregateError(
          [testFailure, ...cleanupErrors],
          "Namespace IAM integration and cleanup failed",
        );
      }
      throw new AggregateError(cleanupErrors, "Namespace IAM integration cleanup failed");
    }
    if (testFailed) {
      throw testFailure;
    }
  },
);
