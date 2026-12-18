import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  listProviderModels,
  modelListLookup,
} from "../../apps/controller/src/connections/model-discovery.ts";
import { acceptedDiscoveryBaseUrl } from "../../packages/occ/src/setup-discovery.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";

function mockLookup(t: TestContext, address: string) {
  t.mock.method(modelListLookup, "resolve", async () => [address]);
}

// The operator catalog command for this same Codex URL keeps every visibility "list"
// slug and ignores priority. A hidden row is not part of that list.
async function discoverCodex(t: TestContext, models: readonly unknown[]) {
  const pages = [
    { chatgpt_account_id: "verified-account", chatgpt_account_is_fedramp: false },
    { models },
  ];
  const fetchPage: typeof fetch = async () => Response.json(pages.shift());
  t.mock.method(globalThis, "fetch", fetchPage);
  return listProviderModels({
    provider: "openai",
    authMethod: "codex_pat",
    apiKey: "at-fixture-token",
  });
}

test("an OpenAI-compatible base URL is the model list destination", async (t) => {
  mockLookup(t, "1.1.1.1");
  let requested = "";
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    requested = String(url);
    return Response.json({ data: [{ id: "nemotron-cascade-2-30b", display_name: "Nemotron" }] });
  });
  const models = await listProviderModels({
    provider: "openai",
    authMethod: "api_key",
    apiKey: "test-key",
    baseUrl: "https://models.example.test/v1",
  });
  assert.equal(requested, "https://models.example.test/v1/models");
  assert.deepEqual(models, [{ id: "nemotron-cascade-2-30b", name: "Nemotron" }]);
});

test("OpenAI-compatible discovery accepts an HTTPS base URL and a path", () => {
  assert.equal(
    acceptedDiscoveryBaseUrl("https://models.example.test"),
    "https://models.example.test",
  );
  assert.equal(
    acceptedDiscoveryBaseUrl("https://models.example.test/v2/"),
    "https://models.example.test/v2",
  );
  assert.equal(acceptedDiscoveryBaseUrl("http://models.example.test/v1"), undefined);
  assert.equal(
    acceptedDiscoveryBaseUrl(
      syntheticCredentialUrl({
        username: "user",
        password: "secret",
        host: "models.example.test",
        pathname: "/v1",
      }),
    ),
    undefined,
  );
});

test("a caller-supplied model list URL is refused when it resolves to a private address", async (t) => {
  mockLookup(t, "10.1.2.3");
  let fetched = false;
  t.mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return Response.json({ data: [] });
  });
  await assert.rejects(
    listProviderModels({
      provider: "openai",
      authMethod: "api_key",
      apiKey: "test-key",
      baseUrl: "https://models.example.test/v1",
    }),
    (error: unknown) => asRecord(error)?.reason === "invalid_request",
  );
  assert.equal(fetched, false);

  await assert.rejects(
    listProviderModels({
      provider: "openai",
      authMethod: "api_key",
      apiKey: "test-key",
      baseUrl: "https://127.0.0.1:8443/internal",
    }),
    (error: unknown) => asRecord(error)?.reason === "invalid_request",
  );
  assert.equal(fetched, false);
});

test("a saved provider model list can use an approved private address", async (t) => {
  let requested = "";
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    requested = String(url);
    return Response.json({ data: [{ id: "private-model", display_name: "Private model" }] });
  });
  const models = await listProviderModels({
    apiKey: "saved-key",
    baseUrl: "https://10.42.0.12:8443/v1",
  });
  assert.equal(requested, "https://10.42.0.12:8443/v1/models");
  assert.deepEqual(models, [{ id: "private-model", name: "Private model" }]);
});

test("Codex model discovery lists the operator catalog when priority is omitted", async (t) => {
  // Listed rows follow the catalog command: visibility list, slug, and an optional name.
  // A hidden row without priority is not a reason to reject those models.
  const listed = await discoverCodex(t, [
    { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list" },
    { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide" },
    { slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "list" },
  ]);
  assert.deepEqual(listed, [
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gpt-5.4", name: "GPT-5.4" },
  ]);

  // When every listed model has a numeric priority, picker order stays that order.
  const ordered = await discoverCodex(t, [
    { slug: "codex-later", display_name: "Later model", visibility: "list", priority: 2 },
    { slug: "codex-hidden", display_name: "Hidden model", visibility: "hide" },
    { slug: "codex-dynamic", display_name: "Codex dynamic", visibility: "list", priority: 1 },
  ]);
  assert.deepEqual(ordered, [
    { id: "codex-dynamic", name: "Codex dynamic" },
    { id: "codex-later", name: "Later model" },
  ]);

  await assert.rejects(
    discoverCodex(t, [{ slug: "bad id", display_name: "Broken", visibility: "list" }]),
    (error: unknown) => {
      const failure = asRecord(error);
      return failure?.name === "ModelDiscoveryError" && failure.reason === "invalid_response";
    },
  );
});
