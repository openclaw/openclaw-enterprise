import assert from "node:assert/strict";
import test from "node:test";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { resourceRecord, resourceRecords } from "../helpers/kubernetes-rendered-resources.ts";
import {
  apiKeyAuth,
  authContext,
  routedOptions,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";

function environmentVariables(entries: unknown) {
  return new Map(
    resourceRecords(entries, "environment variables").map((entry) => {
      assert.ok(typeof entry.name === "string", "environment variable must have a name");
      return [entry.name, entry];
    }),
  );
}

function secretKeyRef(environment: ReadonlyMap<string, Record<string, unknown>>, name: string) {
  const source = resourceRecord(environment.get(name)?.valueFrom, `${name} valueFrom`);
  return resourceRecord(source.secretKeyRef, `${name} secretKeyRef`);
}

function environmentValue(
  environment: ReadonlyMap<string, Record<string, unknown>>,
  name: string,
): string {
  const value = environment.get(name)?.value;
  assert.ok(typeof value === "string", `${name} must have a string value`);
  return value;
}

// A custom provider must consume the admitted model Secret and retain its provider ID.
test("embedded custom providers retain model identity and exact Secret ownership", () => {
  const driver = new KubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
  );
  const environmentName = "OCE_MODEL_API_KEY";
  const providerId = "router";
  const model = "vendor/model";
  const modelRef = `${providerId}/${model}`;
  const apiKey = { source: "env", provider: "default", id: environmentName };
  const configuration = {
    agents: {
      defaults: {
        model: modelRef,
        models: { [modelRef]: { agentRuntime: { id: "openclaw" } } },
      },
    },
    models: {
      providers: {
        [providerId]: {
          baseUrl: "https://router.example.test/v1",
          api: "openai-responses",
          apiKey,
          models: [{ id: model, name: "Routed model" }],
        },
      },
    },
  };
  const candidate = routedRevision(driver, {
    configuration,
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
  });
  const namespace = { name: kubernetesNamespaceName(tenant.id), plane: "execution" } as const;
  const context = authContext(candidate);
  driver.validateHarnessAuth(candidate.harness, candidate.harnessAuth, configuration, {});
  const prepared = driver["harnessAuthForRevision"](candidate, context, namespace);
  const environment = environmentVariables(prepared.environment);
  assert.deepEqual(secretKeyRef(environment, environmentName), {
    name: "occ-model-key",
    key: "value",
  });
  assert.equal(environment.get("OPENAI_API_KEY"), undefined);
  assert.equal(environment.get("ANTHROPIC_API_KEY"), undefined);
  assert.equal(environmentValue(environment, "OPENCLAW_HARNESS_MODEL"), modelRef);
  assert.equal(environmentValue(environment, "OPENCLAW_HARNESS_PROVIDER"), providerId);
  assert.equal(environmentValue(environment, "OPENCLAW_HARNESS_CREDENTIAL_ENV"), environmentName);
  const probe: unknown = JSON.parse(environmentValue(environment, "OPENCLAW_HARNESS_PROBE_CONFIG"));
  const probeRecord = resourceRecord(probe, "probe configuration");
  const providers = resourceRecord(
    resourceRecord(probeRecord.models, "models").providers,
    "providers",
  );
  const provider = resourceRecord(providers[providerId], "selected provider");
  assert.deepEqual(provider.apiKey, apiKey);
  assert.equal(resourceRecords(provider.models, "provider models")[0]?.id, model);
  assert.equal(
    resourceRecord(resourceRecord(probeRecord.agents, "agents").defaults, "defaults").model,
    modelRef,
  );
  assert.deepEqual(configuration.models.providers[providerId].apiKey, apiKey);

  // Both native adapters use the same source contract without rewriting model IDs.
  const messages = structuredClone(configuration);
  messages.models.providers.router.api = "anthropic-messages";
  driver.validateHarnessAuth(candidate.harness, candidate.harnessAuth, messages, {});
  for (const invalidKey of [undefined, "${OPENAI_API_KEY}", { ...apiKey, id: "OTHER_KEY" }]) {
    const { apiKey: _apiKey, ...provider } = configuration.models.providers[providerId];
    const invalid = {
      ...configuration,
      models: {
        providers: {
          [providerId]: invalidKey === undefined ? provider : { ...provider, apiKey: invalidKey },
        },
      },
    };
    assert.throws(
      () => driver.validateHarnessAuth(candidate.harness, candidate.harnessAuth, invalid, {}),
      /models.providers.router.apiKey.*OCE_MODEL_API_KEY/,
    );
  }
  for (const env of [
    { [environmentName]: "fixture" },
    { vars: { [environmentName]: "fixture" } },
  ]) {
    assert.throws(
      () => driver.validateConfiguration({ ...configuration, env }),
      /Harness authentication binding owns model provider environment/,
    );
  }
  assert.throws(
    () =>
      driver["harnessAuthForRevision"](
        candidate,
        {
          harnessAuth: {
            ...context.harnessAuth,
            source: { ...apiKeyAuth.source, id: "other" },
          },
        },
        namespace,
      ),
    /does not match the admitted source/,
  );
  assert.throws(
    () =>
      driver["harnessAuthForRevision"](
        {
          ...candidate,
          harness: { ...candidate.harness, mode: "dedicated" },
        },
        context,
        namespace,
      ),
    /compatible model provider/,
  );
  const missing = { ...configuration, models: { providers: {} } };
  assert.throws(
    () => driver.validateHarnessAuth(candidate.harness, candidate.harnessAuth, missing, {}),
    /compatible model provider/,
  );
});
