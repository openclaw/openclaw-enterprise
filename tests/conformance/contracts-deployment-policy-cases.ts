import assert from "node:assert/strict";
import test from "node:test";
import {
  conflictingAllowances,
  disjointRequests,
  requestPolicyCovered,
  validateMatches,
} from "../../packages/contracts/src/deployment-request-match.ts";
import {
  assertExecutionAdmission,
  assertExecutionReleaseAllowed,
  credentialProxyRoutingDetails,
  credentialSourceMatchesSnapshot,
  protectedRepositoryGitAdmission,
  validateDeploymentPolicy,
  validRequestPath,
  type CredentialSource,
  type CredentialInjectionRule,
  type DeploymentPolicy,
  type DeploymentPolicyValidationContext,
  type DeploymentRequestMatch,
  type DeploymentRequestPolicy,
  type HarnessAuthSnapshot,
} from "../../packages/contracts/src/index.ts";

function calendarAccount(connection: string, environment: string) {
  return {
    bindingRef: connection,
    sourceRef: { kind: "credential_source", id: "cs_" + connection, namespaceId: "ns_example" },
    consumer: { kind: "plugin", pluginId: "calendar", requirement: "account", connection },
    projection: { environment },
  } as const;
}

function credentialPolicyFixture<Policy extends DeploymentRequestPolicy>(
  requestPolicy: Policy,
  port = 443,
) {
  const destination = {
    binary: "/usr/bin/node",
    host: "api.example.org",
    ports: [{ from: port, to: port }],
  };
  const request = { ...destination, requestPolicy };
  const binding = calendarAccount("work", "WORK_TOKEN");
  const authority = {
    destinations: [{ host: destination.host, port, path: requestPolicy.path, method: null }],
    allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
    projection: { environment: "WORK_TOKEN" } as const,
  };
  const policy = {
    networkAccessPolicy: { allowed: [request] },
    bindings: [binding],
    injectionPolicies: [
      {
        bindingRef: binding.bindingRef,
        allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
      },
    ],
  } satisfies DeploymentPolicy;
  const context = {
    targetMayHoldPlaceholders: false,
    ceiling: [{ id: "api", ...destination }],
    sandbox: { wildcards: false, portRanges: false, supportsNetworkPolicy: () => true },
    authorityForBinding: ({ sourceRef, consumer }) =>
      sourceRef.id === "cs_work" && consumer.kind === "plugin" && consumer.connection === "work"
        ? authority
        : undefined,
    proxy: {
      distinguishesExecutable: false,
      distinguishesPort: false,
      rejectsStaleAndMisplacedPlaceholders: true,
      supportsBindingRequest: (_binding, rule) =>
        rule.presentation.header.toLowerCase() === "authorization",
    },
  } satisfies DeploymentPolicyValidationContext;
  return { policy, context, request, binding, authority };
}

function policyRefusals(policy: DeploymentPolicy, context: DeploymentPolicyValidationContext) {
  return validateDeploymentPolicy(policy, context).map(({ path, code }) => [path, code]);
}

export function registerDeploymentPolicyCases(): void {
  test("Numbered HTTP paths need qualified network and injection enforcement", () => {
    const path = "/repositories/10/issues/{number}/comments";
    const { context, authority, policy, request } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path,
    });
    const transport = {
      supportsNumericPathSegments: true,
      enforcesTls: true,
      distinguishesExecutable: true,
    };
    const qualified = {
      ...context,
      sandbox: { ...context.sandbox, ...transport },
      proxy: { ...context.proxy, ...transport },
    };
    assert.deepEqual(validateDeploymentPolicy(policy, qualified), []);
    for (const key of [
      "supportsNumericPathSegments",
      "enforcesTls",
      "distinguishesExecutable",
    ] as const) {
      for (const side of ["sandbox", "proxy"] as const) {
        assert.ok(
          validateDeploymentPolicy(policy, {
            ...qualified,
            [side]: { ...qualified[side], [key]: false },
          }).length,
          side + " " + key,
        );
      }
    }
    const { requestPolicy: _policy, ...hostOnly } = request;
    assert.ok(
      validateDeploymentPolicy(
        { ...policy, networkAccessPolicy: { allowed: [hostOnly] } },
        { ...qualified, sandbox: { ...qualified.sandbox, enforcesTls: false } },
      ).length,
      "a broad network grant cannot replace the Sandbox transport check",
    );
    const agent = {
      subject: "agent" as const,
      host: request.host,
      ports: request.ports,
      requestPolicy: request.requestPolicy,
    };
    const agentRule = { ...agent, presentation: { header: "authorization" } };
    const agentPolicy = {
      ...policy,
      networkAccessPolicy: { allowed: [agent] },
      injectionPolicies: [
        { bindingRef: policy.bindings[0]!.bindingRef, allowedRequests: [agentRule] },
      ],
    };
    const agentContext = {
      ...qualified,
      ceiling: [agent],
      sandbox: { ...qualified.sandbox, supportsAgentSubject: true, distinguishesExecutable: false },
      proxy: { ...qualified.proxy, supportsAgentSubject: true, distinguishesExecutable: false },
      authorityForBinding: () => ({ ...authority, allowedRequests: [agentRule] }),
    };
    assert.deepEqual(validateDeploymentPolicy(agentPolicy, agentContext), []);
    assert.ok(
      validateDeploymentPolicy(agentPolicy, {
        ...agentContext,
        proxy: { ...agentContext.proxy, supportsAgentSubject: false },
      }).length,
    );
    const withPath = (p: string) => ({
      ...request,
      requestPolicy: { ...request.requestPolicy, path: p },
    });
    const literal = withPath("/repositories/10/issues/42/comments");
    const literalInjection = { ...literal, presentation: { header: "authorization" } };
    const narrowed = {
      ...policy,
      networkAccessPolicy: { allowed: [literal] },
      injectionPolicies: [
        { bindingRef: policy.bindings[0]!.bindingRef, allowedRequests: [literalInjection] },
      ],
    };
    assert.deepEqual(validateDeploymentPolicy(narrowed, qualified), []);
    // Each source of numbered authority must retain its own safeguards even
    // when the final request names one literal. An independent literal grant
    // can still authorize it.
    const literalDestination = { ...authority.destinations[0]!, path: literal.requestPolicy.path };
    for (const origin of ["ceiling", "destination", "reviewed"] as const) {
      for (const independent of [false, true]) {
        const choices = <T>(key: typeof origin, pattern: T, exact: T): T[] =>
          origin !== key ? [exact] : independent ? [pattern, exact] : [pattern];
        for (const sandboxTls of [false, true]) {
          for (const proxyTls of [false, true]) {
            const result = validateDeploymentPolicy(narrowed, {
              ...qualified,
              ceiling: choices("ceiling", request, literal),
              sandbox: { ...qualified.sandbox, enforcesTls: sandboxTls },
              proxy: { ...qualified.proxy, enforcesTls: proxyTls },
              authorityForBinding: () => ({
                ...authority,
                destinations: choices(
                  "destination",
                  authority.destinations[0]!,
                  literalDestination,
                ),
                allowedRequests: choices(
                  "reviewed",
                  authority.allowedRequests[0]!,
                  literalInjection,
                ),
              }),
            });
            assert.equal(
              result.length === 0,
              independent || (sandboxTls && proxyTls),
              JSON.stringify({ origin, independent, sandboxTls, proxyTls }),
            );
          }
        }
      }
    }
    assert.ok(
      validateDeploymentPolicy(
        { ...narrowed, networkAccessPolicy: { allowed: [request] } },
        {
          ...qualified,
          proxy: { ...qualified.proxy, enforcesTls: false },
          authorityForBinding: () => ({
            ...authority,
            destinations: [literalDestination],
            allowedRequests: [literalInjection],
          }),
        },
      ).length,
      "numbered network authority still needs a qualified proxy",
    );
    for (const bad of [
      "/repositories/11/issues/{number}/comments",
      "/repositories/10/issues/{number}/events",
      "/repositories/10/issues/42/comments",
    ]) {
      const wrong = withPath(bad);
      assert.ok(
        validateDeploymentPolicy(policy, {
          ...qualified,
          authorityForBinding: () => ({
            ...authority,
            destinations: [{ ...authority.destinations[0]!, path: bad }],
          }),
        }).length,
        "source " + bad,
      );
      assert.ok(
        validateDeploymentPolicy(
          { ...policy, networkAccessPolicy: { allowed: [wrong] } },
          { ...qualified, ceiling: [request] },
        ).length,
        "network " + bad,
      );
    }
  });

  test("Numbered HTTP paths distinguish containment from partial overlap", () => {
    const get = (path: string) => ({ type: "http" as const, method: "GET", path });
    const numbered = get("/a/{number}/comments");
    for (const n of ["1", "42", "9999999999999999999"]) {
      assert.equal(requestPolicyCovered(get("/a/" + n + "/comments"), numbered), true);
    }
    for (const n of ["", "0", "01", "-1", "1.0", "%31", "１", "1/2", "10000000000000000000"]) {
      assert.equal(requestPolicyCovered(get("/a/" + n + "/comments"), numbered), false, n);
    }
    assert.equal(requestPolicyCovered(numbered, get("/a/**")), true);
    assert.equal(requestPolicyCovered(get("/a/**"), numbered), false);
    assert.equal(disjointRequests(numbered, get("/a/42/**")), false);
    assert.equal(disjointRequests(numbered, get("/a/042/**")), true);
    assert.equal(disjointRequests(numbered, get("/a/{number}/events")), true);
    assert.equal(disjointRequests(numbered, get("/a/42/comments/extra")), true);
    const crossing = get("/a/42/{number}");
    assert.equal(disjointRequests(get("/a/{number}/7"), crossing), false);
    assert.equal(requestPolicyCovered(get("/a/{number}/7"), crossing), false);
    assert.equal(requestPolicyCovered(crossing, get("/a/{number}/7")), false);
    for (const path of [
      "/x/{number}/**",
      "/x/{number}/{number}",
      "/x/p{number}",
      "/x/{id}",
      "/x/[1-9]",
    ]) {
      const { request } = credentialPolicyFixture(get(path));
      assert.ok(validateMatches([request], "/test").length, path);
    }
    assert.equal(
      validRequestPath(numbered.path, true),
      false,
      "user-authored destinations remain literal or subtree",
    );
  });

  test("Agent-wide injection needs independent network and consumer authority and both Drivers", () => {
    const { context, authority, binding, request } = credentialPolicyFixture({
      type: "http",
      method: "POST",
      path: "/v1/responses",
    });
    const { binary, ...route } = request;
    const agent = { subject: "agent", ...route } as const;
    const model = { ...binding, consumer: { kind: "model", providerId: "example" } } as const;
    const policy = {
      bindings: [model],
      networkAccessPolicy: { allowed: [agent] },
      injectionPolicies: [
        {
          bindingRef: binding.bindingRef,
          allowedRequests: [{ ...agent, presentation: { header: "authorization" } }],
        },
      ],
    };
    const qualified = {
      ...context,
      ceiling: [agent],
      sandbox: { ...context.sandbox, supportsAgentSubject: true },
      proxy: { ...context.proxy, supportsAgentSubject: true },
      authorityForBinding: () => ({
        ...authority,
        allowedRequests: [{ ...agent, presentation: { header: "authorization" } }],
      }),
    };
    assert.deepEqual(validateDeploymentPolicy(policy, qualified), []);
    for (const missing of [
      { ceiling: context.ceiling },
      { authorityForBinding: () => authority },
      { sandbox: context.sandbox },
      { proxy: context.proxy },
    ]) {
      assert.ok(validateDeploymentPolicy(policy, { ...qualified, ...missing }).length);
    }
    assert.ok(
      validateDeploymentPolicy(
        { ...policy, bindings: [], injectionPolicies: [] },
        { ...qualified, targetMayHoldPlaceholders: true, proxy: context.proxy },
      ).length,
    );
    const read = (allowed: readonly DeploymentRequestMatch[]) =>
      assertExecutionAdmission({
        executionAdmission: { version: 8, mode: "standalone" },
        credentialDeployment: {
          ...policy,
          networkAccessPolicy: { allowed },
          driver: { id: "sandbox", implementation: "sandbox", configurationId: "a".repeat(64) },
          proxyDriverId: "proxy",
        },
      });
    assert.doesNotThrow(() => read([agent]));
    // Persisted rows can bypass the typed inputs. Even unrelated executable
    // allowances must fail closed, and a missing path cannot imply Agent scope.
    for (const allowed of [
      [request],
      [agent, { ...request, host: "other.example.org" }],
      [route],
      [{ ...agent, binary }],
      [{ ...route, subject: "unknown" }],
    ]) {
      assert.throws(() => read(allowed as DeploymentRequestMatch[]), /Invalid staged/);
    }
  });

  test("staged source snapshots stay bound to the selected TokenService instance", () => {
    const source = {
      id: "cs_work",
      namespaceId: "ns_example",
      name: "Work",
      type: "static",
      config: {},
      state: "ready",
      createdAt: "2026-11-20T00:00:00Z",
      ownerCapability: "token_service",
      tokenServiceInstanceId: "instance-a",
    } as const satisfies CredentialSource;
    const snapshot = {
      sourceId: source.id,
      sourceType: source.type,
      tokenServiceInstanceId: "instance-a",
    };
    assert.equal(credentialSourceMatchesSnapshot(source, snapshot), true);
    assert.equal(
      credentialSourceMatchesSnapshot(
        { ...source, tokenServiceInstanceId: "instance-b" },
        snapshot,
      ),
      false,
    );
    assert.equal(
      credentialSourceMatchesSnapshot(source, {
        sourceId: source.id,
        sourceType: source.type,
        credentialGatewayId: "instance-a",
      }),
      false,
    );
  });

  test("staged credential deployment requires its own reader fence and an enforcing Compute", () => {
    const { policy } = credentialPolicyFixture({ type: "http", method: "GET", path: "/events" });
    const staged = {
      executionAdmission: { version: 8, mode: "standalone" },
      credentialDeployment: {
        ...policy,
        driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
        proxyDriverId: "proxy",
      },
    } as const;
    assert.doesNotThrow(() => assertExecutionAdmission(staged));
    assert.equal(protectedRepositoryGitAdmission(staged.executionAdmission), false);
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          executionAdmission: { version: 9, mode: "protected" },
        }),
      /own execution admission/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          credentialDeployment: {
            ...staged.credentialDeployment,
            driver: { ...staged.credentialDeployment.driver, configurationId: "not-a-digest" },
          },
        }),
      { message: "Invalid staged credential deployment admission." },
    );
    const sourceAuth = {
      method: "credential_source" as const,
      sourceId: "cs_work",
      sourceType: "static",
      tokenServiceInstanceId: "instance-a",
    };
    assert.doesNotThrow(() => assertExecutionAdmission({ ...staged, harnessAuth: sourceAuth }));
    // A persisted TokenService snapshot cannot gain auth authority from a legacy Harness login mode.
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          harnessAuth: { ...sourceAuth, loginMode: "api_key" } as unknown as HarnessAuthSnapshot,
        }),
      /Invalid staged credential source snapshot/,
    );
    assert.throws(() => assertExecutionReleaseAllowed(staged), /exact installation and release/);
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          executionAdmission: { version: 2, mode: "unprotected" },
        }),
      /own execution admission/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          executionAdmission: { version: 2, mode: "unprotected" },
          harnessAuth: {
            method: "credential_source",
            sourceId: "cs_work",
            sourceType: "static",
            tokenServiceInstanceId: "instance-a",
          },
        }),
      /own execution admission/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          executionAdmission: { version: 2, mode: "unprotected" },
          credentialSources: [
            { sourceId: "cs_work", sourceType: "static", tokenServiceInstanceId: "instance-a" },
          ],
        }),
      /own execution admission/,
    );
    assert.throws(
      () => assertExecutionAdmission({ executionAdmission: staged.executionAdmission }),
      /Invalid staged/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          credentialDeployment: { ...staged.credentialDeployment, injectionPolicies: [] },
        }),
      /Invalid staged/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          credentialDeployment: {
            ...staged.credentialDeployment,
            injectionPolicies: [
              {
                ...policy.injectionPolicies[0]!,
                allowedRequests: [
                  {
                    ...policy.injectionPolicies[0]!.allowedRequests[0]!,
                    host: "other.example.org",
                  },
                ],
              },
            ],
          },
        }),
      /Invalid staged/,
    );
  });

  test("credential injection needs independent network permission for the exact HTTP request or MCP tool", () => {
    const http = { type: "http", method: "GET", path: "/events" } as const;
    const mcp = {
      type: "mcp",
      method: "tools/call",
      path: "/mcp",
      toolName: "events_read",
    } as const;
    for (const [allowed, other] of [
      [http, { ...http, path: "/admin" }],
      [http, { ...http, method: "DELETE" }],
      [mcp, { ...mcp, toolName: "events_write" }],
    ] as const) {
      // Source and reviewed consumer policy permit the injected request. Only the network differs.
      const { policy, context, request } = credentialPolicyFixture(other);
      assert.deepEqual(policyRefusals(policy, context), []);
      assert.deepEqual(
        policyRefusals(
          {
            ...policy,
            networkAccessPolicy: { allowed: [{ ...request, requestPolicy: allowed }] },
          },
          context,
        ),
        [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]],
      );
    }
  });

  test("a proxy qualifies the proposed deployment policy without admission authority", () => {
    const { policy, context, binding, request } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/events",
    });
    const expected = [
      binding,
      { ...request, presentation: { header: "authorization" } },
      { ...policy },
    ];
    let observed: unknown;
    const proxy: NonNullable<DeploymentPolicyValidationContext["proxy"]> = {
      ...context.proxy,
      supportsBindingRequest(...args) {
        observed = args;
        return true;
      },
    };
    assert.deepEqual(policyRefusals(policy, { ...context, proxy }), []);
    assert.deepEqual(observed, expected);
  });

  test("a source subtree includes its base and descendants while same-host discovery stays credentialless", () => {
    const {
      policy: calendar,
      context,
      request,
      binding,
      authority,
    } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/calendar/**",
    });
    const atPath = (path: string) => ({
      ...request,
      requestPolicy: { ...request.requestPolicy, path },
    });
    // The consumer can use either endpoint, but this particular account is scoped to Calendar.
    const reviewed = {
      ...authority,
      allowedRequests: [{ ...atPath("/**"), presentation: { header: "authorization" } }],
    };
    const policy = {
      ...calendar,
      networkAccessPolicy: {
        allowed: [
          request,
          atPath("/$discovery/rest"),
          atPath("/admin"),
          atPath("/calendar-archive"),
        ],
      },
    };
    function inject(path: string) {
      return policyRefusals(
        {
          ...policy,
          injectionPolicies: [
            {
              bindingRef: binding.bindingRef,
              allowedRequests: [{ ...atPath(path), presentation: { header: "authorization" } }],
            },
          ],
        },
        { ...context, authorityForBinding: () => reviewed },
      );
    }
    for (const path of ["/calendar/**", "/calendar", "/calendar/events", "/calendar/events/**"]) {
      assert.deepEqual(inject(path), [], path);
    }
    for (const path of ["/$discovery/rest", "/admin", "/calendar-archive"]) {
      assert.deepEqual(
        inject(path),
        [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]],
        path,
      );
    }
  });

  test("each injection destination needs a source endpoint covering its host, port, path and method together", () => {
    const { policy, context, binding, request, authority } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/calendar/**",
    });
    const { binary, host, ports } = request;
    const httpOnly = { binary, host: "http-only.example.org", ports };
    // Each proposed route is allowed by the consumer and the Sandbox. Only the source is narrower.
    for (const rule of [
      { binary, host, ports },
      { ...request, ports: [{ from: 443, to: 444 }] },
      { ...request, host: "other.example.org" },
      httpOnly,
      { ...httpOnly, requestPolicy: { type: "mcp", path: "/mcp", method: "tools/list" } },
    ] satisfies DeploymentRequestMatch[]) {
      const allowedRequests = [{ ...rule, presentation: { header: "authorization" } }];
      const result = policyRefusals(
        {
          ...policy,
          networkAccessPolicy: { allowed: [rule] },
          injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests }],
        },
        {
          ...context,
          authorityForBinding: () => ({
            ...authority,
            destinations: [
              ...authority.destinations,
              { host: "other.example.org", port: 444, path: "/calendar/**", method: null },
              // Neither a transport allowance nor an MCP selector guarantees the HTTP verb.
              { host: httpOnly.host, port: 443, path: "/**", method: "POST" },
            ],
            allowedRequests,
          }),
          ceiling: [{ id: "route", binary, host: rule.host, ports: rule.ports }],
          sandbox: { ...context.sandbox, portRanges: true },
        },
      );
      assert.deepEqual(result, [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]]);
    }
  });

  test("staged MCP admission compares canonical UTF-8 recipient paths exactly", () => {
    const operation = { type: "mcp", method: "tools/list" } as const;
    for (const path of ["/caf%C3%A9/mcp", "/team%20space/mcp"]) {
      const { policy, context } = credentialPolicyFixture({ ...operation, path });
      assert.deepEqual(policyRefusals(policy, context), [], path);
    }

    // The supplied source destination uses the composed spelling. The decomposed path is distinct.
    const { policy, context, authority } = credentialPolicyFixture({
      ...operation,
      path: "/cafe%CC%81/mcp",
    });
    assert.deepEqual(
      policyRefusals(policy, {
        ...context,
        authorityForBinding: () => ({
          ...authority,
          destinations: authority.destinations.map((endpoint) => ({
            ...endpoint,
            path: "/caf%C3%A9/mcp",
          })),
        }),
      }),
      [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]],
    );

    // All three policies agree. Invalid UTF-8, ambiguous path segments and alternate encodings still fail.
    for (const path of [
      "/caf%C3/mcp",
      "/caf%c3%a9/mcp",
      "/team%2Fspace/mcp",
      "/team%2520space/mcp",
      "/%2E%2E/mcp",
      "/%EF%BC%8E%EF%BC%8E/mcp", // Two fullwidth dots normalize to a parent segment.
    ]) {
      const invalid = credentialPolicyFixture({ ...operation, path });
      assert.deepEqual(
        policyRefusals(invalid.policy, invalid.context),
        [["/bindings/0", "INVALID_VALUE"]],
        path,
      );
    }
  });

  test("a reviewed MCP connection limits the executable, method and tool despite network permission", () => {
    const {
      policy: calendar,
      context,
      request,
      binding,
    } = credentialPolicyFixture({
      type: "mcp",
      method: "tools/call",
      path: "/mcp",
      toolName: "events_read",
    });
    const { binary, host, ports } = request;
    const otherBinary = "/usr/bin/curl";
    const policy = {
      ...calendar,
      networkAccessPolicy: {
        allowed: [
          { binary, host, ports },
          { binary: otherBinary, host, ports },
        ],
      },
    };
    const enforced = {
      ...context,
      ceiling: [...context.ceiling, { id: "client", binary: otherBinary, host, ports }],
      proxy: { ...context.proxy, distinguishesExecutable: true },
    };
    assert.deepEqual(policyRefusals(policy, enforced), []);
    for (const extra of [
      { ...request, binary: otherBinary },
      { ...request, requestPolicy: { type: "mcp", path: "/mcp", method: "tools/list" } },
      { ...request, requestPolicy: { ...request.requestPolicy, toolName: "events_write" } },
    ] satisfies DeploymentRequestMatch[]) {
      assert.deepEqual(
        policyRefusals(
          {
            ...policy,
            injectionPolicies: [
              {
                bindingRef: binding.bindingRef,
                allowedRequests: [{ ...extra, presentation: { header: "authorization" } }],
              },
            ],
          },
          enforced,
        ),
        [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]],
      );
    }
  });

  test("the Sandbox must qualify the exact union of overlapping HTTP grants", () => {
    const {
      policy: calendar,
      context,
      request,
      binding,
    } = credentialPolicyFixture({ type: "http", method: "GET", path: "/calendar/**" }, 8443);
    const { binary, host, ports } = request;
    const https = [{ from: 443, to: 443 }];
    const bothPorts = [...https, ...ports];
    const events = {
      ...request,
      requestPolicy: { ...request.requestPolicy, path: "/calendar/events" },
    };
    const network = {
      allowed: [
        { ...request, ports: https },
        { ...events, ports: bothPorts },
      ],
    };
    const policy = {
      networkAccessPolicy: network,
      bindings: [],
      injectionPolicies: [],
    };
    const bothPortsContext = {
      ...context,
      ceiling: [{ id: "api", binary, host, ports: bothPorts }],
    };
    assert.deepEqual(policyRefusals(policy, bothPortsContext), []);
    assert.deepEqual(
      policyRefusals(policy, {
        ...bothPortsContext,
        sandbox: { ...context.sandbox, supportsNetworkPolicy: () => false },
      }),
      [["/networkAccessPolicy/allowed", "INVALID_VALUE"]],
    );
    // An unrestricted rule at the same endpoint could also allow every unselected operation.
    assert.deepEqual(
      policyRefusals(
        {
          ...policy,
          networkAccessPolicy: { allowed: [request, { binary, host, ports }] },
        },
        bothPortsContext,
      ),
      [["/networkAccessPolicy/allowed/1", "INVALID_VALUE"]],
    );
    // The source and consumer permit the subtree on 8443. Only its events path has network access there.
    const bound = { ...calendar, networkAccessPolicy: network };
    const portAware = {
      ...bothPortsContext,
      proxy: { ...context.proxy, distinguishesPort: true },
    };
    assert.deepEqual(
      policyRefusals(
        {
          ...bound,
          injectionPolicies: [
            {
              bindingRef: binding.bindingRef,
              allowedRequests: [{ ...events, presentation: { header: "authorization" } }],
            },
          ],
        },
        portAware,
      ),
      [],
    );
    assert.deepEqual(policyRefusals(bound, portAware), [
      ["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"],
    ]);
  });

  test("a proxy must distinguish every reachable executable and port outside the binding", () => {
    const {
      policy: calendar,
      context,
      request,
      binding,
      authority,
    } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/calendar/**",
    });
    const additionalRoutes: [typeof request, "distinguishesExecutable" | "distinguishesPort"][] = [
      [
        {
          ...request,
          binary: "/usr/bin/curl",
          // Deserialized records can have different prototypes while matching the same request.
          requestPolicy: Object.assign(Object.create(null), request.requestPolicy),
        },
        "distinguishesExecutable",
      ],
      [{ ...request, ports: [{ from: 8443, to: 8443 }] }, "distinguishesPort"],
    ];
    for (const [extra, distinction] of additionalRoutes) {
      const policy = { ...calendar, networkAccessPolicy: { allowed: [request, extra] } };
      const reachable = {
        ...context,
        ceiling: [
          ...context.ceiling,
          { id: "other", binary: extra.binary, host: extra.host, ports: extra.ports },
        ],
      };
      assert.deepEqual(policyRefusals(policy, reachable), [
        ["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"],
      ]);
      assert.deepEqual(
        policyRefusals(policy, { ...reachable, proxy: { ...context.proxy, [distinction]: true } }),
        [],
      );
    }
    // Even when both callers have reviewed access, an indistinguishable caller
    // must not get the other executable's header on the same destination.
    const curl = { ...request, binary: "/usr/bin/curl" };
    const split = [
      { ...request, presentation: { header: "authorization" } },
      { ...curl, presentation: { header: "x-api-key" } },
    ];
    const splitPolicy = {
      ...calendar,
      networkAccessPolicy: { allowed: [request, curl] },
      injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: split }],
    };
    const splitContext = {
      ...context,
      ceiling: [...context.ceiling, curl],
      proxy: { ...context.proxy, supportsBindingRequest: () => true },
      authorityForBinding: () => ({ ...authority, allowedRequests: split }),
    };
    assert.ok(policyRefusals(splitPolicy, splitContext).length);
    assert.deepEqual(
      policyRefusals(splitPolicy, {
        ...splitContext,
        proxy: { ...splitContext.proxy, distinguishesExecutable: true },
      }),
      [],
    );

    // Both executables may use this binding. The Sandbox restricts curl to one calendar path.
    const narrow = {
      ...request,
      binary: "/usr/bin/curl",
      requestPolicy: { ...request.requestPolicy, path: "/calendar/events" },
    };
    const allowedRequests = [request, narrow].map((rule) => ({
      ...rule,
      presentation: { header: "authorization" },
    }));
    assert.deepEqual(
      policyRefusals(
        {
          ...calendar,
          networkAccessPolicy: { allowed: [request, narrow] },
          injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests }],
        },
        {
          ...context,
          ceiling: [
            ...context.ceiling,
            { id: "curl", host: narrow.host, ports: narrow.ports, binary: narrow.binary },
          ],
          authorityForBinding: () => ({ ...authority, allowedRequests }),
        },
      ),
      [],
    );
  });

  test("consumer bindings sharing a source keep separate policies and presentations", () => {
    const {
      policy: calendar,
      context,
      binding,
      request,
      authority,
    } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/calendar/**",
    });
    const events = {
      ...calendarAccount("events", "EVENTS_TOKEN"),
      sourceRef: binding.sourceRef,
      consumer: {
        kind: "plugin",
        pluginId: "events",
        requirement: "account",
        connection: "events",
      },
    } as const;
    const other = {
      ...request,
      requestPolicy: { ...request.requestPolicy, path: "/calendar/events" },
    };
    const eventsAuthority = {
      ...authority,
      projection: { environment: "EVENTS_TOKEN" } as const,
      allowedRequests: [{ ...other, presentation: { header: "authorization" } }],
    };
    const eventsPolicy = {
      bindingRef: events.bindingRef,
      allowedRequests: [{ ...other, presentation: { header: "authorization" } }],
    };
    const policy = {
      ...calendar,
      networkAccessPolicy: { allowed: [request, other] },
      bindings: [binding, events],
      injectionPolicies: [...calendar.injectionPolicies, eventsPolicy],
    };
    const bothConsumers = {
      ...context,
      authorityForBinding: (id) =>
        id.bindingRef === events.bindingRef &&
        id.sourceRef.id === binding.sourceRef.id &&
        id.consumer.kind === "plugin" &&
        id.consumer.pluginId === "events" &&
        id.consumer.connection === "events"
          ? eventsAuthority
          : context.authorityForBinding(id),
    } satisfies DeploymentPolicyValidationContext;
    // Two consumers share the source but keep distinct placeholders and reviewed request policies.
    assert.deepEqual(policyRefusals(policy, bothConsumers), []);
    assert.deepEqual(
      policyRefusals(
        {
          ...policy,
          bindings: [events],
          injectionPolicies: [eventsPolicy],
        },
        bothConsumers,
      ),
      [],
    );
    assert.deepEqual(
      policyRefusals(
        { ...policy, networkAccessPolicy: { allowed: [other, request] } },
        bothConsumers,
      ),
      [],
    );
    // A unique environment variable can still differ from the one reviewed for this connection.
    assert.deepEqual(
      policyRefusals(
        {
          ...calendar,
          bindings: [
            { ...binding, projection: { ...binding.projection, environment: "OTHER_TOKEN" } },
          ],
        },
        context,
      ),
      [["/bindings/0", "INVALID_VALUE"]],
    );
    assert.deepEqual(policyRefusals(policy, context), [["/bindings/1", "INVALID_VALUE"]]);
    assert.deepEqual(
      policyRefusals(
        {
          ...policy,
          injectionPolicies: [
            ...calendar.injectionPolicies,
            {
              bindingRef: events.bindingRef,
              allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
            },
          ],
        },
        bothConsumers,
      ),
      [["/injectionPolicies/1/allowedRequests/0", "INVALID_VALUE"]],
    );
    assert.deepEqual(policyRefusals({ ...policy, bindings: [binding] }, bothConsumers), [
      ["/injectionPolicies/1", "INVALID_VALUE"],
    ]);
    assert.deepEqual(
      policyRefusals({ ...policy, injectionPolicies: calendar.injectionPolicies }, bothConsumers),
      [["/injectionPolicies", "INVALID_VALUE"]],
    );
    assert.deepEqual(
      policyRefusals(
        {
          ...policy,
          bindings: [binding, { ...events, projection: binding.projection }],
        },
        bothConsumers,
      ),
      [["/bindings/1", "INVALID_VALUE"]],
    );
    assert.deepEqual(
      policyRefusals(calendar, {
        ...context,
        proxy: { ...context.proxy, rejectsStaleAndMisplacedPlaceholders: false },
      }),
      [["/injectionPolicies/0", "INVALID_VALUE"]],
    );
  });

  test("each reviewed request authorizes only its own header, including on a shared host", () => {
    const { policy, context, request, binding, authority } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/reports/**",
    });
    const publish = {
      ...request,
      requestPolicy: { type: "http", method: "POST", path: "/exports" },
    } as const;
    const read = { ...request, presentation: { header: "authorization" } };
    const write = { ...publish, presentation: { header: "x-api-key" } };
    const reviewed = [read, write];
    const proxy = { ...context.proxy, supportsBindingRequest: () => true };
    const check = (rules: readonly CredentialInjectionRule[], approved = reviewed) =>
      policyRefusals(
        {
          ...policy,
          networkAccessPolicy: { allowed: [request, publish] },
          injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: rules }],
        },
        {
          ...context,
          proxy,
          authorityForBinding: () => ({
            ...authority,
            destinations: [{ ...authority.destinations[0]!, path: "/**" }],
            allowedRequests: approved,
          }),
        },
      );
    assert.deepEqual(check([{ ...read, presentation: { header: "Authorization" } }, write]), []);
    const swapped = [
      { ...read, presentation: write.presentation },
      { ...write, presentation: read.presentation },
    ];
    for (const rule of swapped) {
      assert.deepEqual(check([rule]), [
        ["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"],
      ]);
    }
    const overlap = {
      ...read,
      requestPolicy: { ...read.requestPolicy, path: "/reports/today" },
      presentation: write.presentation,
    };
    // A Driver cannot authorize conflicting headers even if it claims to support both.
    assert.ok(check([read, overlap], [read, overlap]).length);
    assert.deepEqual(check([read, { ...overlap, presentation: { header: "AUTHORIZATION" } }]), []);
    for (const header of ["", " bad", "name:", "a b", "foo\n", "å", ":authority"]) {
      assert.deepEqual(check([{ ...read, presentation: { header } }]), [
        ["/injectionPolicies/0/allowedRequests/0/presentation", "INVALID_VALUE"],
      ]);
    }
  });

  test("a model POST requires static source approval for that method at the same destination", () => {
    const { policy, context, request, binding, authority } = credentialPolicyFixture({
      type: "http",
      method: "POST",
      path: "/v1/responses",
    });
    const model = {
      ...binding,
      consumer: { kind: "model", providerId: "approved-responses" },
      projection: { environment: "MODEL_KEY" },
    } as const;
    const get = { host: request.host, port: 443, path: "/v1/responses", method: "GET" };
    const post = { ...get, method: "POST" };
    function admit(destinations: (typeof get)[]) {
      return policyRefusals(
        { ...policy, bindings: [model] },
        {
          ...context,
          authorityForBinding: () => ({
            ...authority,
            destinations,
            projection: { environment: "MODEL_KEY" },
          }),
        },
      );
    }
    // The model profile and network allow POST on 443. A source may approve a different method there.
    const refused = [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]];
    assert.deepEqual(admit([get]), refused);
    assert.deepEqual(admit([get, { ...post, port: 8443 }]), refused);
    assert.deepEqual(admit([post]), []);
    const unspecified = { ...post };
    Reflect.deleteProperty(unspecified, "method");
    assert.deepEqual(admit([unspecified]), refused);
  });

  test("model admission checks the reviewed provider presentation before proxy support", () => {
    const {
      policy: calendar,
      context,
      binding,
      authority,
    } = credentialPolicyFixture({
      type: "http",
      method: "POST",
      path: "/v1/messages",
    });
    const model = {
      ...binding,
      consumer: { kind: "model", providerId: "approved-messages" },
      projection: { environment: "MODEL_KEY" },
    } as const;
    const approved = {
      ...calendar.injectionPolicies[0]!,
      allowedRequests: [
        { ...calendar.networkAccessPolicy.allowed[0]!, presentation: { header: "x-api-key" } },
      ],
    };
    const reviewed = {
      ...authority,
      allowedRequests: approved.allowedRequests,
      projection: { environment: "MODEL_KEY" } as const,
    };
    const authorityForBinding: NonNullable<
      DeploymentPolicyValidationContext["authorityForBinding"]
    > = ({ bindingRef, sourceRef, consumer }) =>
      bindingRef === binding.bindingRef &&
      sourceRef.namespaceId === binding.sourceRef.namespaceId &&
      sourceRef.id === binding.sourceRef.id &&
      consumer.kind === "model" &&
      consumer.providerId === "approved-messages"
        ? reviewed
        : undefined;
    const policy = { ...calendar, bindings: [model], injectionPolicies: [approved] };
    const modelContext = { ...context, authorityForBinding };
    const bothHeaders = { ...context.proxy, supportsBindingRequest: () => true };
    assert.deepEqual(policyRefusals(policy, { ...modelContext, proxy: bothHeaders }), []);
    assert.deepEqual(policyRefusals(policy, modelContext), [
      ["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"],
    ]);
    const refused = [["/bindings/0", "INVALID_VALUE"]];
    const missingLookup = { ...modelContext, proxy: bothHeaders };
    Reflect.deleteProperty(missingLookup, "authorityForBinding");
    assert.deepEqual(policyRefusals(policy, missingLookup), refused);
    const missingProjection = { ...reviewed };
    Reflect.deleteProperty(missingProjection, "projection");
    assert.deepEqual(
      policyRefusals(policy, {
        ...modelContext,
        proxy: bothHeaders,
        authorityForBinding: () => missingProjection,
      }),
      refused,
    );
    assert.deepEqual(
      policyRefusals({ ...calendar, bindings: [model] }, { ...modelContext, proxy: bothHeaders }),
      [["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"]],
    );
  });

  test("withdrawing the last binding still guards the remaining network routes", () => {
    const { policy, context } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/events",
    });
    const retained = {
      ...policy,
      bindings: [],
      injectionPolicies: [],
    };
    const afterWithdrawal = { ...context, targetMayHoldPlaceholders: true };
    assert.deepEqual(policyRefusals(retained, afterWithdrawal), []);
    assert.deepEqual(
      policyRefusals(retained, {
        ...afterWithdrawal,
        proxy: { ...context.proxy, rejectsStaleAndMisplacedPlaceholders: false },
      }),
      [["/injectionPolicies", "INVALID_VALUE"]],
    );
  });

  test("mandatory proxy routing covers credentialless destinations and every allowed port", () => {
    const ports = [{ from: 443, to: 443 }];
    const api = { host: "api.example.org", ports };
    const publicApi = { host: "public.example.org", ports: [...ports, { from: 8443, to: 8443 }] };
    const network = {
      allowed: [api, publicApi].map((route) => ({ ...route, binary: "/usr/bin/node" })),
    };
    const endpoint = { host: "proxy.example.org", port: 8443 };
    const check = (destinations: (typeof api)[], canEnforce: boolean) =>
      credentialProxyRoutingDetails(network, { endpoint, destinations }, () => canEnforce).map(
        ({ path, code }) => [path, code],
      );
    assert.deepEqual(check([api, publicApi], true), []);
    assert.deepEqual(check([api], true), [["/proxyRouting/destinations", "INVALID_VALUE"]]);
    assert.deepEqual(check([api, { ...publicApi, ports }], true), [
      ["/proxyRouting/destinations", "INVALID_VALUE"],
    ]);
    assert.deepEqual(check([api, publicApi], false), [["/proxyRouting", "INVALID_VALUE"]]);
  });

  test("conflictingAllowances compares subjects explicitly instead of raw binary equality", () => {
    const endpoint = { host: "api.example.org", ports: [{ from: 443, to: 443 }] };
    const http = { type: "http", method: "POST", path: "/v1/responses" } as const;
    const mcp = { type: "mcp", method: "tools/list", path: "/v1/responses" } as const;
    const agentHttp: DeploymentRequestMatch = {
      subject: "agent",
      ...endpoint,
      requestPolicy: http,
    };
    const agentUnrestricted: DeploymentRequestMatch = { subject: "agent", ...endpoint };
    const agentMcp: DeploymentRequestMatch = { subject: "agent", ...endpoint, requestPolicy: mcp };
    const nodeHttp: DeploymentRequestMatch = {
      binary: "/usr/bin/node",
      ...endpoint,
      requestPolicy: http,
    };
    const nodeUnrestricted: DeploymentRequestMatch = { binary: "/usr/bin/node", ...endpoint };
    const curlUnrestricted: DeploymentRequestMatch = { binary: "/usr/bin/curl", ...endpoint };

    // Matching subjects with overlapping destinations and mixed selector kinds conflict.
    assert.equal(conflictingAllowances(agentHttp, agentUnrestricted), true);
    assert.equal(conflictingAllowances(agentHttp, agentMcp), true);
    assert.equal(conflictingAllowances(nodeHttp, nodeUnrestricted), true);

    // Distinct or malformed subjects never match as the same subject.
    assert.equal(conflictingAllowances(nodeHttp, curlUnrestricted), false);
    assert.equal(conflictingAllowances(agentHttp, nodeUnrestricted), false);
    assert.equal(conflictingAllowances(nodeHttp, agentUnrestricted), false);
    assert.equal(
      conflictingAllowances(
        { ...endpoint, requestPolicy: http } as unknown as DeploymentRequestMatch,
        endpoint as unknown as DeploymentRequestMatch,
      ),
      false,
    );
    assert.equal(
      conflictingAllowances(
        {
          subject: "agent",
          binary: "/usr/bin/node",
          ...endpoint,
          requestPolicy: http,
        } as unknown as DeploymentRequestMatch,
        agentUnrestricted,
      ),
      false,
    );

    // validateMatches rejects overlapping mixed-selector Agent grants while allowing disjoint HTTP methods.
    assert.deepEqual(
      validateMatches([agentHttp, agentUnrestricted], "/allowed").map(({ path, code }) => [
        path,
        code,
      ]),
      [["/allowed/1", "INVALID_VALUE"]],
    );
    assert.deepEqual(
      validateMatches(
        [agentHttp, { subject: "agent", ...endpoint, requestPolicy: { ...http, method: "GET" } }],
        "/allowed",
      ),
      [],
    );
  });
}
