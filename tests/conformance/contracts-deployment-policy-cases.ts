import assert from "node:assert/strict";
import test from "node:test";
import {
  ANY_EXECUTABLE,
  assertExecutionAdmission,
  assertExecutionReleaseAllowed,
  credentialProxyRoutingDetails,
  credentialSourceMatchesSnapshot,
  deploymentNetworkDisjointFromCredentials,
  requestCovered,
  sandboxDeploymentNetworkRequests,
  sandboxNetworkGrantsWithinCeiling,
  validateDeploymentPolicy,
  validateInjectionRules,
  validateMatches,
  type CredentialSource,
  type CredentialInjectionRule,
  type DeploymentPolicy,
  type DeploymentPolicyValidationContext,
  type DeploymentRequestMatch,
  type DeploymentRequestPolicy,
  type HarnessAuthSnapshot,
  type OpenClawConfigurationDocument,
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
  test("Agent-wide injection needs independent network and consumer authority and both Drivers", () => {
    const { context, authority, binding, request } = credentialPolicyFixture({
      type: "http",
      method: "POST",
      path: "/v1/responses",
    });
    const { binary, ...route } = request;
    const agent = { binary: ANY_EXECUTABLE, ...route };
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
      authorityForBinding: () => ({
        ...authority,
        allowedRequests: [{ ...agent, presentation: { header: "authorization" } }],
      }),
    };
    assert.deepEqual(validateDeploymentPolicy(policy, qualified), []);
    // A ceiling for one executable cannot authorize the whole Agent, even without HTTP limits.
    const { requestPolicy: _requestPolicy, ...agentTransport } = agent;
    const transportPolicy = {
      ...policy,
      networkAccessPolicy: { allowed: [agentTransport] },
    };
    assert.deepEqual(
      validateDeploymentPolicy(transportPolicy, { ...qualified, ceiling: [agentTransport] }),
      [],
    );
    assert.ok(
      validateDeploymentPolicy(transportPolicy, {
        ...qualified,
        ceiling: [{ binary, host: agent.host, ports: agent.ports }],
      }).some(({ code }) => code === "OUTSIDE_CEILING"),
    );
    for (const missing of [
      { ceiling: context.ceiling },
      { authorityForBinding: () => authority },
      { sandbox: { ...context.sandbox, supportsNetworkPolicy: () => false } },
      { proxy: { ...context.proxy, supportsBindingRequest: () => false } },
    ]) {
      assert.ok(validateDeploymentPolicy(policy, { ...qualified, ...missing }).length);
    }
    assert.ok(
      validateDeploymentPolicy(
        { ...policy, bindings: [], injectionPolicies: [] },
        {
          ...qualified,
          targetMayHoldPlaceholders: true,
          proxy: { ...context.proxy, rejectsStaleAndMisplacedPlaceholders: false },
        },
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
    assert.doesNotThrow(() => read([agent, { ...request, host: "other.example.org" }]));
    // Comparing equally malformed requests cannot establish network or injection approval.
    for (const invalid of [route, { ...agent, subject: "agent" }, { ...agent, binary: null }]) {
      const match = invalid as unknown as DeploymentRequestMatch;
      assert.equal(requestCovered(match, [match]), false);
      assert.equal(sandboxNetworkGrantsWithinCeiling([match], [match]), false);
    }
    // Stored records must carry an explicit selector, even on an unrelated route.
    for (const allowed of [
      [request],
      [agent, { ...route, host: "other.example.org" }],
      [agent, { ...route, subject: "agent" }],
      [{ ...agent, subject: "agent" }],
      [agent, { ...route, binary: null }],
      [agent, { ...route, binary: "/usr/../bin/curl" }],
    ]) {
      assert.throws(() => read(allowed as unknown as DeploymentRequestMatch[]), /Invalid staged/);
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
    const { policy, binding } = credentialPolicyFixture({
      type: "http",
      method: "GET",
      path: "/events",
    });
    const staged = {
      executionAdmission: { version: 8, mode: "standalone" },
      credentialDeployment: {
        ...policy,
        driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
        proxyDriverId: "proxy",
      },
    } as const;
    assert.doesNotThrow(() => assertExecutionAdmission(staged));
    const sandboxPolicy = {
      driverId: "sandbox",
      implementation: "openshell",
      version: 1,
      defaults: {},
      additions: [],
    };
    const storage = {
      binary: ANY_EXECUTABLE,
      host: "storage.example.org",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/**" } as const,
    };
    const download = { ...storage, id: "download", bindingRef: binding.bindingRef };
    const revision = {
      ...staged,
      credentialDeployment: {
        ...staged.credentialDeployment,
        networkAccessPolicy: { allowed: [...policy.networkAccessPolicy.allowed, storage] },
      },
      sandboxPolicy: { ...sandboxPolicy, deploymentGrants: [download] },
    };
    assert.doesNotThrow(() => assertExecutionAdmission(revision));
    // A malformed saved addition or integration grant must stop execution before Compute.
    const retired = { ...download, subject: "agent" };
    assert.throws(
      () => sandboxDeploymentNetworkRequests([retired]),
      /Invalid deployment network grant/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...revision,
          sandboxPolicy: { ...sandboxPolicy, deploymentGrants: [retired] },
        }),
      /Invalid deployment network grant/,
    );
    const savedGrant = {
      id: "report",
      binary: ANY_EXECUTABLE,
      host: "reports.example.org",
      ports: storage.ports,
    };
    const saved = { ...sandboxPolicy, additions: [savedGrant] };
    Reflect.deleteProperty(savedGrant, "binary");
    assert.throws(
      () => assertExecutionAdmission({ ...staged, sandboxPolicy: saved }),
      /Configuration validation failed/,
    );
    // Recovery must not fall back to this Worker's defaults if the snapshot lost its own.
    const { defaults: _defaults, ...missing } = sandboxPolicy;
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          sandboxPolicy: missing as typeof sandboxPolicy,
        }),
      /Sandbox policy defaults/,
    );
    // The reader must refuse corrupt selectors before handing the revision to a Driver.
    const readDefaults = (implementation: string, defaults: OpenClawConfigurationDocument) =>
      assertExecutionAdmission({
        executionAdmission: { version: 2, mode: "unprotected" },
        sandboxPolicy: { ...sandboxPolicy, implementation, defaults },
      });
    const endpoint = { host: "reports.example.org", ports: [8443] };
    const rule = { name: "reports", endpoints: [endpoint] };
    const explicit = { ...rule, binaries: [{ path: ANY_EXECUTABLE }] };
    for (const implementation of ["openshell", "strands-box"]) {
      assert.doesNotThrow(() => readDefaults(implementation, { reports: explicit }));
      for (const reports of [
        rule,
        { ...rule, binaries: null },
        { ...rule, binaries: [] },
        { ...rule, binaries: [{ path: null }] },
        { ...rule, binaries: [{ path: "/usr/../bin/curl" }] },
        { ...explicit, subject: "agent" },
        { ...explicit, binary: ANY_EXECUTABLE },
        { ...explicit, endpoints: [{ ...endpoint, subject: "agent" }] },
      ]) {
        assert.throws(() => readDefaults(implementation, { reports }), /Sandbox policy defaults/);
      }
    }
    assert.doesNotThrow(() =>
      readDefaults("openshell", {
        reports: { ...rule, binaries: [{ path: "/usr/bin/*" }] },
      }),
    );
    assert.throws(
      () =>
        readDefaults("strands-box", {
          reports: { ...rule, binaries: [{ path: "/usr/bin/curl" }] },
        }),
      /Sandbox policy defaults/,
    );
    // Other Drivers own the contents of their opaque defaults.
    assert.doesNotThrow(() => readDefaults("external", { reports: { subject: "opaque" } }));
    // A detached restriction cannot protect any addition on replay.
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...staged,
          sandboxPolicy: {
            ...sandboxPolicy,
            publicOnlyAdditions: [{ id: "missing", ports: storage.ports }],
          },
        }),
      /public-only/,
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
    assert.throws(() => assertExecutionReleaseAllowed(staged), /staged credential delivery/);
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
    // A caller-aware Proxy still needs port isolation if the other port is open to everyone.
    const allOnOtherPort = {
      ...request,
      binary: ANY_EXECUTABLE,
      ports: [{ from: 8443, to: 8443 }],
    };
    const sharedPolicy = {
      ...calendar,
      networkAccessPolicy: { allowed: [request, allOnOtherPort] },
    };
    const sharedContext = {
      ...context,
      ceiling: [...context.ceiling, allOnOtherPort],
      proxy: { ...context.proxy, distinguishesExecutable: true },
    };
    assert.deepEqual(policyRefusals(sharedPolicy, sharedContext), [
      ["/injectionPolicies/0/allowedRequests/0", "INVALID_VALUE"],
    ]);
    assert.deepEqual(
      policyRefusals(sharedPolicy, {
        ...sharedContext,
        proxy: { ...sharedContext.proxy, distinguishesPort: true },
      }),
      [],
    );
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

  test("whole-Agent requests overlap executable-specific access on the same destination", () => {
    const endpoint = { host: "api.example.org", ports: [{ from: 443, to: 443 }] };
    const http = { type: "http", method: "POST", path: "/v1/responses" } as const;
    const mcp = { type: "mcp", method: "tools/list", path: "/v1/responses" } as const;
    const agentHttp: DeploymentRequestMatch = {
      binary: ANY_EXECUTABLE,
      ...endpoint,
      requestPolicy: http,
    };
    const agentUnrestricted: DeploymentRequestMatch = { binary: ANY_EXECUTABLE, ...endpoint };
    const agentMcp: DeploymentRequestMatch = {
      binary: ANY_EXECUTABLE,
      ...endpoint,
      requestPolicy: mcp,
    };
    const nodeHttp: DeploymentRequestMatch = {
      binary: "/usr/bin/node",
      ...endpoint,
      requestPolicy: http,
    };
    const nodeUnrestricted: DeploymentRequestMatch = { binary: "/usr/bin/node", ...endpoint };
    const curlUnrestricted: DeploymentRequestMatch = { binary: "/usr/bin/curl", ...endpoint };

    for (const matches of [
      [agentHttp, agentUnrestricted],
      [agentHttp, agentMcp],
      [agentHttp, nodeUnrestricted],
      [nodeHttp, agentUnrestricted],
      [nodeHttp, nodeUnrestricted],
    ]) {
      assert.deepEqual(
        validateMatches(matches, "/allowed").map(({ path, code }) => [path, code]),
        [["/allowed/1", "INVALID_VALUE"]],
      );
    }
    assert.deepEqual(validateMatches([nodeHttp, curlUnrestricted], "/allowed"), []);
    const disjoint = { ...agentHttp, requestPolicy: { ...http, method: "GET" } };
    assert.deepEqual(validateMatches([agentHttp, disjoint], "/allowed"), []);
    const inject = (rule: DeploymentRequestMatch) =>
      validateInjectionRules(
        [
          { ...rule, presentation: { header: "authorization" } },
          { ...nodeHttp, presentation: { header: "x-api-key" } },
        ],
        "/injection",
      );
    assert.equal(inject(agentHttp)[0]?.path, "/injection/1");
    assert.deepEqual(inject(disjoint), []);
  });

  test("credential_source bindings enforce request headers, sourceId alignment, and uniqueness", () => {
    const sourceId = "cs_00000000-0000-4000-8000-000000000011";
    const secondSourceId = "cs_00000000-0000-4000-8000-000000000012";
    const request: DeploymentRequestMatch = {
      binary: "/usr/bin/curl",
      host: "api.example.org",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/v1/items" },
    };
    const rule: CredentialInjectionRule = {
      ...request,
      presentation: { header: "authorization" },
    };
    const binding = {
      bindingRef: `credential_source:${sourceId}`,
      sourceRef: { kind: "credential_source" as const, namespaceId: "ns_example", id: sourceId },
      consumer: { kind: "credential_source" as const, sourceId },
      projection: { environment: "REST_API_TOKEN" },
    };
    const policy: DeploymentPolicy = {
      networkAccessPolicy: { allowed: [request] },
      bindings: [binding],
      injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: [rule] }],
    };
    const context: DeploymentPolicyValidationContext = {
      ceiling: [
        { binary: "/usr/bin/curl", host: "api.example.org", ports: [{ from: 443, to: 443 }] },
      ],
      sandbox: {
        wildcards: false,
        portRanges: false,
        supportsNetworkPolicy: () => true,
      },
      targetMayHoldPlaceholders: true,
      authorityForBinding: ({ sourceRef }) => ({
        destinations: [
          {
            host: "api.example.org",
            port: 443,
            path: "/v1/**",
            method: null,
            methods: ["GET"],
          },
        ],
        allowedRequests: [rule],
        projection:
          sourceRef.id === sourceId
            ? { environment: "REST_API_TOKEN" }
            : { environment: "SECOND_API_TOKEN" },
      }),
      proxy: {
        distinguishesExecutable: true,
        distinguishesPort: true,
        rejectsStaleAndMisplacedPlaceholders: true,
        supportsBindingRequest: (_binding, candidate) =>
          candidate.presentation.header.toLowerCase() === "authorization",
      },
    };
    assert.deepEqual(validateDeploymentPolicy(policy, context), []);

    // A direct Source request must use port 443, even when the Source and ceiling allow another.
    const port8443: DeploymentRequestMatch = { ...request, ports: [{ from: 8443, to: 8443 }] };
    const port8443Rule: CredentialInjectionRule = {
      ...port8443,
      presentation: { header: "authorization" },
    };
    assert.deepEqual(
      validateDeploymentPolicy(
        {
          ...policy,
          networkAccessPolicy: { allowed: [port8443] },
          injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: [port8443Rule] }],
        },
        {
          ...context,
          ceiling: [{ ...context.ceiling[0]!, ports: [{ from: 8443, to: 8443 }] }],
          authorityForBinding: () => ({
            destinations: [{ host: "api.example.org", port: 8443, path: "/v1/**", method: null }],
            allowedRequests: [port8443Rule],
            projection: { environment: "REST_API_TOKEN" },
          }),
        },
      ).map(({ path, message }) => [path, message]),
      [
        [
          "/injectionPolicies/0/allowedRequests/0",
          "A direct credential Source request needs a DNS host, port 443 and a standard HTTP method.",
        ],
      ],
    );

    // Disallowed HTTP method on manual OAuth destination is rejected by sourceCoversRequest.
    const postRequest: DeploymentRequestMatch = {
      ...request,
      requestPolicy: { type: "http", method: "POST", path: "/v1/items" },
    };
    const postRule: CredentialInjectionRule = {
      ...postRequest,
      presentation: { header: "authorization" },
    };
    assert.equal(
      validateDeploymentPolicy(
        {
          ...policy,
          networkAccessPolicy: { allowed: [postRequest] },
          injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: [postRule] }],
        },
        {
          ...context,
          authorityForBinding: () => ({
            destinations: [
              {
                host: "api.example.org",
                port: 443,
                path: "/v1/**",
                method: null,
                methods: ["GET"],
              },
            ],
            allowedRequests: [postRule],
            projection: { environment: "REST_API_TOKEN" },
          }),
        },
      )[0]?.path,
      "/injectionPolicies/0/allowedRequests/0",
    );

    // Unapproved header presentation is rejected.
    assert.equal(
      validateDeploymentPolicy(
        {
          ...policy,
          injectionPolicies: [
            {
              bindingRef: binding.bindingRef,
              allowedRequests: [{ ...request, presentation: { header: "x-api-key" } }],
            },
          ],
        },
        context,
      )[0]?.path,
      "/injectionPolicies/0/allowedRequests/0",
    );

    // Mismatched consumer.sourceId vs sourceRef.id is rejected.
    assert.equal(
      validateDeploymentPolicy(
        {
          ...policy,
          bindings: [
            { ...binding, consumer: { kind: "credential_source", sourceId: secondSourceId } },
          ],
        },
        context,
      )[0]?.path,
      "/bindings/0",
    );

    // Duplicate environment variable across distinct credential_source bindings is rejected.
    const secondBinding = {
      bindingRef: `credential_source:${secondSourceId}`,
      sourceRef: {
        kind: "credential_source" as const,
        namespaceId: "ns_example",
        id: secondSourceId,
      },
      consumer: { kind: "credential_source" as const, sourceId: secondSourceId },
      projection: { environment: "REST_API_TOKEN" },
    };
    assert.equal(
      validateDeploymentPolicy(
        {
          ...policy,
          bindings: [binding, secondBinding],
          injectionPolicies: [
            { bindingRef: binding.bindingRef, allowedRequests: [rule] },
            { bindingRef: secondBinding.bindingRef, allowedRequests: [rule] },
          ],
        },
        context,
      )[0]?.path,
      "/bindings/1",
    );

    // assertExecutionAdmission accepts valid credential_source standalone deployments and rejects mismatches.
    const revision = {
      executionAdmission: { version: 8 as const, mode: "standalone" as const },
      credentialDeployment: {
        driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
        proxyDriverId: "proxy",
        ...policy,
      },
    };
    assert.doesNotThrow(() => assertExecutionAdmission(revision));
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment,
            bindings: [
              { ...binding, consumer: { kind: "credential_source", sourceId: secondSourceId } },
            ],
          },
        }),
      /Invalid staged credential deployment admission/,
    );
    assert.throws(
      () =>
        assertExecutionAdmission({
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment,
            injectionPolicies: [
              {
                bindingRef: binding.bindingRef,
                allowedRequests: [request as unknown as CredentialInjectionRule],
              },
            ],
          },
        }),
      /Invalid staged credential deployment admission/,
    );
  });
}

test("hostname wildcard ceilings preserve label boundaries, executables and port coverage", () => {
  const grant = (host: string, from = 443, to = from): DeploymentRequestMatch => ({
    binary: "/usr/bin/curl",
    host,
    ports: [{ from, to }],
  });
  const ceiling = [grant("build-*.example.test", 443), grant("build-*.example.test", 444)];
  for (const host of ["build-a.example.test", "build-prod*.example.test"]) {
    assert.equal(sandboxNetworkGrantsWithinCeiling([grant(host, 443, 444)], ceiling), true);
  }
  for (const host of [
    "build-a.extra.example.test",
    "build-a.example.test.evil",
    "*.example.test",
    "build-**.example.test",
  ]) {
    assert.equal(sandboxNetworkGrantsWithinCeiling([grant(host)], ceiling), false, host);
  }
  assert.equal(
    sandboxNetworkGrantsWithinCeiling(
      [{ ...grant("build-a.example.test"), binary: "/usr/bin/git" }],
      ceiling,
    ),
    false,
  );
  assert.equal(
    sandboxNetworkGrantsWithinCeiling([grant("build-a.example.test", 445)], ceiling),
    false,
  );
  assert.equal(
    sandboxNetworkGrantsWithinCeiling([grant("build-a*.example.test")], [grant("*.example.test")]),
    true,
  );
  assert.equal(
    sandboxNetworkGrantsWithinCeiling(
      [grant("build.example.test")],
      [grant("build*.example.test")],
    ),
    true,
  );
  // Overlapping prefix and suffix patterns need not contain one another.
  const publicRequest = {
    ...grant("build-*.example.test"),
    requestPolicy: { type: "http", method: "GET", path: "/**" },
  } as const;
  const injection = {
    bindingRef: "secret",
    allowedRequests: [
      { ...grant("*-prod.example.test"), presentation: { header: "authorization" } },
    ],
  } as const;
  assert.equal(deploymentNetworkDisjointFromCredentials([publicRequest], [injection]), false);
  assert.equal(
    deploymentNetworkDisjointFromCredentials(
      [{ ...publicRequest, host: "other.example.test" }],
      [injection],
    ),
    true,
  );
});
