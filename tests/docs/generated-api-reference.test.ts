import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import test from "node:test";
import { Check } from "typebox/value";

import { documentApiExamples } from "../../scripts/document-api-examples.ts";
import {
  generateApiReferenceOutputs,
  httpMethods,
} from "../../scripts/generate-occ-api-reference.ts";

const contractPath = fileURLToPath(
  new URL("../../packages/contracts/openapi/occ-api.openapi.json", import.meta.url),
);

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function readContract(): Promise<unknown> {
  const document: unknown = JSON.parse(await readFile(contractPath, "utf8"));
  return document;
}

function record(value: unknown, context: string): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value), context);
  return value as Record<string, unknown>;
}

function contractPaths(document: unknown) {
  return record(record(document, "OpenAPI document").paths, "OpenAPI paths");
}

function permissionsFor(operation: Record<string, unknown>): unknown[] {
  const permissions = operation["x-openclaw-permissions"];
  assert.ok(Array.isArray(permissions), `${String(operation.operationId)} permissions are missing`);
  return permissions;
}

// A path item also holds path-level keys (`parameters`, `summary`); only HTTP
// methods are operations, as in the generator.
function contractOperations(document: unknown) {
  return Object.entries(contractPaths(document)).flatMap(([path, pathItem]) =>
    Object.entries(record(pathItem, path))
      .filter(([method]) => httpMethods.has(method))
      .map(([method, operation]) => record(operation, `${method} ${path}`)),
  );
}

test("example enrichment preserves the generated contract and rejects duplicate operations", async () => {
  const document = await readContract();
  const original = structuredClone(document);
  assert.equal(documentApiExamples(document), document);
  assert.deepEqual(document, original);

  const operations = contractOperations(document);
  const [first, second] = operations;
  assert.ok(first && second);
  second.operationId = first.operationId;
  assert.throws(() => documentApiExamples(document), /Missing or duplicate operationId/);
});

test("generated API reference stays on the approved single page", async () => {
  const document = await readContract();
  const outputs = generateApiReferenceOutputs(document);
  // Legal path-level keys are not operations and must not change the reference.
  const [firstPath] = Object.entries(contractPaths(document));
  assert.ok(firstPath);
  Object.assign(record(firstPath[1], firstPath[0]), {
    summary: "Path-level summary",
    parameters: [],
  });
  assert.deepEqual(generateApiReferenceOutputs(document), outputs);

  assert.deepEqual(
    outputs.map((output) => output.path),
    ["docs/reference/api.md", "docs/reference/cheatsheets/api.md"],
  );

  const page = outputs[0].content;
  // The Resources table counts each tag's operations from the contract, singular for one.
  const operationsByTag = new Map<string, number>();
  for (const operation of contractOperations(document)) {
    const { tags } = operation;
    assert.ok(tags === undefined || Array.isArray(tags));
    const tag: unknown = tags?.[0] ?? "Untagged";
    assert.ok(typeof tag === "string");
    operationsByTag.set(tag, (operationsByTag.get(tag) ?? 0) + 1);
  }
  assert.ok((operationsByTag.get("Agents") ?? 0) > 1);
  assert.ok(
    [...operationsByTag.values()].includes(1),
    "No tag has exactly one operation, so the singular label is untested",
  );
  for (const [tag, count] of operationsByTag) {
    const label = count === 1 ? "1 operation" : `${count} operations`;
    assert.match(
      page,
      new RegExp(`^\\| \\[${escapeRegExp(tag)}\\]\\(#[^)]+\\) \\| ${label} \\|$`, "m"),
    );
  }
  assert.match(
    page,
    /\[`GET \/namespaces\/\{namespaceId\}\/agents\/\{agentId\}\/workspace\/files\/\{name\}`\]\(#get-namespacesnamespaceidagentsagentidworkspacefilesname\)/,
  );
  assert.match(
    page,
    /^#### `GET \/namespaces\/\{namespaceId\}\/agents\/\{agentId\}\/workspace\/files\/\{name\}`/m,
  );
  assert.match(
    page,
    /<span id="get-namespacesnamespaceidagentsagentidworkspacefilesname"><\/span>/,
  );
  assert.doesNotMatch(page, /api\/agents-workspace\.md/);

  const operationIds = contractOperations(document).map((operation) => operation.operationId);
  for (const operationId of operationIds) {
    assert.ok(typeof operationId === "string");
    const matches =
      page.match(new RegExp(`\\*\\*Operation ID:\\*\\* \`${escapeRegExp(operationId)}\``, "g")) ??
      [];
    assert.equal(matches.length, 1, `${operationId} appears ${matches.length} times`);
  }
});

test("OAuth callbacks require state on both paths and iss on the shared path", async () => {
  const paths = contractPaths(await readContract());
  for (const path of ["/oauth/callback", "/oauth/callback/{callbackId}"]) {
    const operation = record(record(paths[path], path).get, path);
    assert.ok(Array.isArray(operation.parameters));
    const query = operation.parameters
      .map((parameter) => record(parameter, path))
      .filter((parameter) => parameter.in === "query");
    assert.equal(query.find(({ name }) => name === "state")?.required, true);
    assert.equal(query.find(({ name }) => name === "iss")?.required, path === "/oauth/callback");
  }
});

test("every operation with a request body documents 413 and 415", async () => {
  // The controller answers an oversized body 413 and a non-JSON media type 415 on every
  // route that reads a body; updateCredentialSource and the /api/auth/* operations
  // documented neither.
  const document = await readContract();
  const missing = contractOperations(document)
    .filter((operation) => operation.requestBody !== undefined)
    .filter((operation) => {
      const responses = record(operation.responses, "operation responses");
      return !("413" in responses && "415" in responses);
    })
    .map((operation) => operation.operationId);
  assert.deepEqual(missing, []);
});

test("AccessBinding creation documents request body target read permissions", async () => {
  const document = await readContract();
  const path = "/namespaces/{namespaceId}/iam/access-bindings";
  const pathItem = record(contractPaths(document)[path], path);
  const operation = record(pathItem.post, "createIAMAccessBinding OpenAPI operation is missing");

  // Every bindable target kind requires read on the exact request body target.
  const targets = [
    "agent",
    "agent_revision",
    "configuration",
    "credential_source",
    "namespace",
    "preset",
    "service_account",
  ];
  assert.deepEqual(operation["x-openclaw-permissions"], [
    { action: "administer", resourceKind: "installation", scope: "requested" },
    { action: "read", resourceKind: "namespace", scope: "requested" },
    ...targets.map((resourceKind) => ({
      action: "read",
      resourceKind,
      scope: "request_body",
      condition: "iam_binding_target",
    })),
  ]);
});

test("Agent plugin and first deployment operations document conditional grants", async () => {
  const document = await readContract();
  const agentPath = "/namespaces/{namespaceId}/agents/{agentId}";
  const paths = contractPaths(document);
  const permissions = (suffix: string, method: string) => {
    const path = `${agentPath}${suffix}`;
    const pathItem = record(paths[path], path);
    return permissionsFor(record(pathItem[method], `${method} ${path}`));
  };
  const capabilities = permissions("/plugins/capabilities", "get");
  const discovery = permissions("/plugins", "post");
  const details = permissions("/plugins/details", "post");
  const deploy = permissions("/deploy", "post");

  const agentRead = { action: "read", resourceKind: "agent", scope: "requested" };
  const hostedSource = {
    action: "operate",
    resourceKind: "credential_source",
    scope: "requested",
    condition: "authenticated_plugin_discovery",
  };
  assert.ok(
    capabilities.some((permission) => record(permission, "permission").action === "update"),
  );
  assert.ok(capabilities.some((permission) => isDeepStrictEqual(permission, agentRead)));
  for (const permissions of [discovery, details]) {
    assert.ok(permissions.some((permission) => isDeepStrictEqual(permission, agentRead)));
    assert.ok(permissions.some((permission) => isDeepStrictEqual(permission, hostedSource)));
  }
  for (const action of ["read", "operate"]) {
    assert.ok(
      deploy.some((permission) =>
        isDeepStrictEqual(permission, {
          action,
          resourceKind: "agent",
          scope: "requested",
          condition: "missing_runtime_credentials",
        }),
      ),
    );
  }
});

test("Agent and CredentialSource operations document the permissions they check", async () => {
  const document = await readContract();
  const operations = new Map(
    contractOperations(document).map((operation) => [operation.operationId, operation]),
  );
  const permissions = (operationId: string) => {
    const operation = operations.get(operationId);
    assert.ok(operation, `${operationId} OpenAPI operation is missing`);
    return permissionsFor(operation);
  };
  const installationGrants = (operationId: string) =>
    permissions(operationId).filter(
      (permission) => record(permission, "permission").resourceKind === "installation",
    );
  for (const [operationId, condition] of [
    ["createAgent", "gateway_managed_mode_disabled"],
    ["validateAgentCreate", "gateway_managed_mode_disabled"],
    ["updateAgent", "gateway_managed_mode_changed"],
  ] as const) {
    assert.deepEqual(
      installationGrants(operationId),
      [
        { action: "administer", resourceKind: "installation", scope: "installation", condition },
        ...(operationId === "validateAgentCreate"
          ? []
          : [
              {
                action: "administer",
                resourceKind: "installation",
                scope: "installation",
                condition: "github_app_client_selection",
              },
            ]),
      ],
      operationId,
    );
  }
  // Deploy applies the mode already authorized on the saved draft.
  assert.deepEqual(installationGrants("deployAgent"), []);
  assert.deepEqual(
    permissions("deployAgent").filter((permission) =>
      String(record(permission, "permission").condition).startsWith("github_app_source"),
    ),
    [
      {
        action: "operate",
        resourceKind: "credential_source",
        scope: "requested",
        condition: "github_app_source_for_deployment",
      },
      {
        action: "create",
        resourceKind: "credential_source",
        scope: "namespace",
        condition: "github_app_source_missing",
      },
    ],
  );

  const sourceOperate = (scope: string) => ({
    action: "operate",
    resourceKind: "credential_source",
    scope,
    condition: "bound_credential_source",
  });
  for (const [operationId, scope] of [
    ["createAgent", "request_body"],
    ["provisionAgent", "request_body"],
    ["updateAgent", "requested"],
    ["deployAgent", "requested"],
  ] as const) {
    assert.ok(
      permissions(operationId).some((permission) =>
        isDeepStrictEqual(permission, sourceOperate(scope)),
      ),
      operationId,
    );
  }
  // Source registration and update deliver write-only material directly to TokenService.
  assert.deepEqual(permissions("createCredentialSource"), [
    { action: "create", resourceKind: "credential_source", scope: "namespace" },
    {
      action: "administer",
      resourceKind: "installation",
      scope: "installation",
      condition: "inference_source_enrollment",
    },
  ]);
  assert.deepEqual(permissions("updateCredentialSource"), [
    { action: "update", resourceKind: "credential_source", scope: "requested" },
  ]);

  const page = generateApiReferenceOutputs(document)[0].content;
  assert.match(page, /^\| `operate` \| `credential_source` \| `requested` \(when bound\) \|$/m);
});

test("operations without a request body do not list 413 or 415", async () => {
  // The reference introduction says when any request answers 413 or 415; an operation
  // lists them only when it takes a body. Three bodiless operations listed them.
  const document = await readContract();
  const listed = contractOperations(document)
    .filter((operation) => operation.requestBody === undefined)
    .filter((operation) => {
      const responses = record(operation.responses, "operation responses");
      return "413" in responses || "415" in responses;
    })
    .map((operation) => operation.operationId);
  assert.deepEqual(listed, []);
});

test("every operation with a request body documents 400", async () => {
  // Every body is validated against its operation's schema before the handler runs. Eleven
  // /api/auth/* operations, whose schemas are inline rather than in the shared route
  // contract, once omitted the 400 that validation answers.
  const document = await readContract();
  const missing = contractOperations(document)
    .filter((operation) => operation.requestBody !== undefined)
    .filter((operation) => !("400" in record(operation.responses, "operation responses")))
    .map((operation) => operation.operationId);
  assert.deepEqual(missing, []);
});

test("the error envelope table documents the shared ErrorResponse, not an inline copy", async () => {
  // Inline /api/auth/* error schemas also carry `details` so schema 400s keep their field
  // pointers. The reference introduction must still describe the shared envelope's codes
  // and limits, which those inline copies do not repeat.
  const document = await readContract();
  const page = generateApiReferenceOutputs(document)[0].content;
  const section = page.slice(page.indexOf("## Error responses"), page.indexOf("## Resources"));
  assert.match(section, /^\| `error\.code` \| `"INVALID_REQUEST" or /m);
  assert.match(
    section,
    /^\| `error\.message` \| `string` \| Yes \| min length: 1; max length: 256 \|$/m,
  );
});

test("Source creation documents and validates pending enrollment separately from a ready Source", async () => {
  const operation = contractOperations(await readContract()).find(
    (entry) => entry.operationId === "createCredentialSource",
  );
  const responses = record(operation?.responses, "Source responses");
  function response(code: number, name = "example") {
    const content = record(record(responses[code], "response").content, "content");
    const json = record(content["application/json"], "JSON response");
    const example = record(record(json.examples, "examples")[name], name);
    return { schema: record(json.schema, "schema"), value: record(example.value, "value") };
  }
  const created = response(201);
  const ready = response(201, "readyInference");
  const accepted = response(202);
  const staticSource = record(created.value.data, "created Source");
  assert.equal(staticSource.type, "static");
  const inference = record(ready.value.data, "ready inference Source");
  assert.equal(inference.type, "oauth2-client-credentials");
  assert.equal(inference.state, "ready");
  const pending = record(accepted.value.data, "accepted Source");
  assert.equal(pending.type, "oauth2-client-credentials");
  assert.equal(pending.state, "registering");
  assert.deepEqual(pending.status, { state: "pending", reason: "activation_pending" });
  for (const { value } of [created, ready]) {
    assert.ok(Check(created.schema, value));
    assert.ok(!Check(accepted.schema, value));
  }
  assert.ok(Check(accepted.schema, accepted.value));
  assert.ok(!Check(created.schema, accepted.value));

  // A ready inference Source cannot also report a pending enrollment.
  const mixed = { ...ready.value, data: { ...inference, status: pending.status } };
  assert.ok(!Check(created.schema, mixed));
  assert.ok(!Check(accepted.schema, mixed));
  // Other Source types can still report owner status alongside their saved state.
  const status = { state: "ready" };
  assert.ok(!Check(created.schema, { ...ready.value, data: { ...inference, status } }));
  assert.ok(Check(created.schema, { ...created.value, data: { ...staticSource, status } }));
});
