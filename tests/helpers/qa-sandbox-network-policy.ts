import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { AgentRevisionWire, AgentWire } from "../../packages/contracts/src/api/resources.ts";
import type { SandboxPolicyViewWire } from "../../packages/contracts/src/api/sandbox-policy.ts";
import { createResourceScope } from "../fixtures/repository-credentials/resources.ts";
import { fetchLoopback } from "./console-fixture-transport.ts";
import { listen } from "./listen.ts";
import { protectedText, registerQaSecret } from "./qa-secrets.ts";
import { waitFor } from "./qa-wait.ts";

interface Input {
  apiOrigin: string;
  serviceKeyFile: string;
  namespaceId: string;
  configurationId: string;
  sourceId: string;
  address: string;
  port: number;
}

const exact = "exact.qa.test";
const alias = "one.private.qa.test";
const deeper = "deep.one.private.qa.test";

async function privateFile(file: string, label: string) {
  try {
    return await protectedText(file, label, { exactMode: 0o600 });
  } catch {
    // File system errors include the operator's private path.
    throw new Error(`Use an owned, readable, mode-0600 file for ${label}.`);
  }
}

async function preparedInstallation() {
  const file = process.env.OCC_TEST_SANDBOX_NETWORK_INPUT_FILE;
  assert.ok(file && isAbsolute(file), "Select a private Sandbox network input file.");
  const text = await privateFile(file, "Sandbox network inputs");
  let input: Input;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Error("Invalid Sandbox network input JSON.");
  }
  const { apiOrigin, serviceKeyFile, namespaceId, configurationId, sourceId, address, port } =
    input;
  assert.ok(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+$/.test(apiOrigin), "Use a loopback OCC API.");
  assert.match(namespaceId, /^ns_[a-f0-9-]{36}$/);
  assert.match(configurationId, /^cfg_[a-f0-9-]{36}$/);
  assert.match(sourceId, /^cs_[a-f0-9-]{36}$/);
  assert.ok(
    isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address),
    "Use a test-owned private IPv4 address on this runner.",
  );
  assert.ok(Number.isInteger(port) && port > 0 && port < 65535, "Reserve two adjacent TCP ports.");
  assert.ok(isAbsolute(serviceKeyFile));
  const raw = await privateFile(serviceKeyFile, "OCC service key");
  let key: string;
  try {
    key = raw.startsWith("{") ? JSON.parse(raw).data.key : raw;
    assert.ok(typeof key === "string" && /^occ_[A-Za-z0-9_-]+$/.test(key));
  } catch {
    throw new Error("Expected an OCC service key or CLI response.");
  }
  registerQaSecret(key);
  async function request(method: string, path: string, status: number | number[], body?: object) {
    const response = await fetchLoopback(apiOrigin + path, {
      method,
      headers: { "x-api-key": key, ...(body && { "content-type": "application/json" }) },
      signal: AbortSignal.timeout(path.endsWith("/chat") ? 300_000 : 30_000),
      ...(body && { body: JSON.stringify(body) }),
    });
    const allowed = Array.isArray(status) ? status : [status];
    assert.ok(
      allowed.includes(response.status),
      `${method} ${path} returned HTTP ${response.status}`,
    );
    return response;
  }
  async function data<T>(method: string, path: string, status: number, body?: object): Promise<T> {
    const response = await request(method, path, status, body);
    const envelope = await response.json().catch(() => assert.fail("Invalid OCC JSON response."));
    return (envelope as { data: T }).data;
  }
  return { input, request, data };
}

// Require positive controls on both sides of each set of requests. Only the listener
// knows the observed Host headers and whether credentials reached the test destination.
async function networkObserver(
  scope: ReturnType<typeof createResourceScope>,
  { address, port }: Input,
) {
  const hits: string[] = [];
  let credentials = false;
  for (const listenerPort of [port, port + 1]) {
    const server = createServer((request, response) => {
      credentials ||= ["authorization", "proxy-authorization", "cookie"].some(
        (name) => request.headers[name] !== undefined,
      );
      hits.push(`${listenerPort} ${request.method} ${request.headers.host}${request.url}`);
      response.writeHead(200, { connection: "close" }).end();
    });
    await listen(scope, server, address, { port: listenerPort });
  }

  return async (chat: (script: string) => Promise<void>, expanded: boolean) => {
    const path = `/qa-${randomUUID()}`;
    const curl = "/usr/bin/curl -q --fail --silent --max-time 8 --output /dev/null";
    const control = `http://${exact}:${port}${path}`;
    const probes = [
      [alias, port],
      [deeper, port],
      [address, port],
      [exact, port + 1],
    ] as const;
    const script = [
      "set -eu",
      `${curl} ${control}/before`,
      ...probes.map(
        ([host, p], i) => `${curl} http://${host}:${p}${path}/${i} && p${i}=1 || p${i}=0`,
      ),
      `${curl} "${control}/after-$p0$p1$p2$p3"`,
    ].join("\n");
    await chat(script);
    assert.equal(credentials, false, "A credential reached the ordinary HTTP listener.");
    const hit = (host: string, p: number, name: string) =>
      `${p} GET ${host}${p === 80 ? "" : `:${p}`}${path}/${name}`;
    const expected = [
      hit(exact, port, "before"),
      ...(expanded ? probes.map(([host, p], i) => hit(host, p, String(i))) : []),
      hit(exact, port, expanded ? "after-1111" : "after-0000"),
    ];
    assert.ok(
      isDeepStrictEqual(hits.splice(0), expected),
      expanded
        ? "Expected all four exact grants to reach the listener."
        : "Expected only the two controls on the original policy.",
    );
  };
}

export async function verifySandboxNetworkPolicy(driver: "openshell" | "strands-box") {
  const { input, request, data } = await preparedInstallation();
  const { namespaceId, configurationId, sourceId, address, port } = input;
  const scope = createResourceScope({ cleanupTimeoutMs: 360_000 });
  try {
    const observe = await networkObserver(scope, input);
    const base = `/namespaces/${namespaceId}/agents`;
    const agent = await data<AgentWire>("POST", base, 201, {
      name: `qa-network-${randomUUID()}`,
      configurationId,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId },
      credentialSources: [{ sourceId }],
    });
    const path = `${base}/${agent.id}`;
    scope.after(async () => {
      await request("DELETE", path, [202, 404]);
      await waitFor("test Agent deletion", async () => {
        const response = await request("GET", path, [200, 404]);
        return response.status === 404;
      });
    });
    const networking = `${path}/sandbox-policy/networking`;
    const view = () => data<SandboxPolicyViewWire>("GET", networking, 200);
    const current = () => data<AgentWire>("GET", path, 200);
    await request("PATCH", `${networking}/editing`, 200, { enabled: true });
    const initial = await view();
    assert.equal(initial.configuration?.implementation, driver);
    assert.equal(initial.capability?.distinguishesExecutable, driver === "openshell");
    assert.equal(initial.capability?.live, driver === "openshell");
    assert.deepEqual(initial.policy.additions, []);

    // Omitting the executable asks for the whole Agent. Only curl has this port.
    const version = initial.policy.version;
    const ports = [{ from: port, to: port }];
    const curlOnly = { id: "curl", host: deeper, ports: [{ from: port + 1, to: port + 1 }] };
    const save = (expectedVersion: number, additions: object[], status = 200) =>
      request("PUT", networking, status, { expectedVersion, additions });
    const validate = (additions: object[]) =>
      data("POST", `${networking}/validate`, 200, { expectedVersion: version, additions });
    assert.partialDeepStrictEqual(await validate([curlOnly]), {
      success: false,
      error: { details: [{ code: "OUTSIDE_CEILING" }] },
    });
    await save(version, [curlOnly], 409);
    const curlGrant = { ...curlOnly, binary: "/usr/bin/curl" };
    assert.ok(
      initial.ceiling.some(
        (rule) =>
          rule.host === deeper &&
          rule.binary === curlGrant.binary &&
          isDeepStrictEqual(rule.ports, curlGrant.ports),
      ),
      "Delegate the second port on the deeper name to curl only.",
    );
    if (driver === "strands-box") {
      assert.partialDeepStrictEqual(await validate([curlGrant]), {
        success: false,
        error: { details: [{ path: "/additions/0/binary", code: "INVALID_VALUE" }] },
      });
      await save(version, [curlGrant], 409);
    } else {
      assert.partialDeepStrictEqual(await validate([curlGrant]), { success: true });
    }
    const origin = { id: "origin", host: exact, ports };
    const model = { id: "model", host: "api.openai.com", ports: [{ from: 443, to: 443 }] };
    const additions = [
      origin,
      model,
      { id: "wildcard", binary: "/**", host: "*.private.qa.test", ports },
    ];
    const normalized = additions.map((rule) => ({ ...rule, binary: "/**" }));
    assert.deepEqual(await validate(additions), {
      success: true,
      data: {
        additions: normalized,
        restrictions: [
          { host: model.host, port: 443, requests: [{ method: "POST", path: "/v1/responses" }] },
        ],
      },
    });
    assert.deepEqual((await view()).policy, initial.policy);
    await save(version, additions);
    const saved = (await view()).policy;
    assert.equal(saved.version, version + 1);
    assert.deepEqual(saved.additions, normalized);

    async function deploy(policyVersion: number) {
      const revision = await data<AgentRevisionWire>("POST", `${path}/deploy`, 202, {});
      assert.equal(revision.development, false);
      assert.equal(revision.harness.id, "codex");
      assert.equal(revision.harness.mode, "dedicated");
      assert.equal(revision.sandboxDriverId, initial.configuration?.driverId);
      await waitFor(
        "Sandbox deployment",
        async () => {
          const deployment = await data<{ status: string }>(
            "GET",
            `${path}/deployments/${revision.id}`,
            200,
          );
          assert.notEqual(deployment.status, "failed");
          return deployment.status === "succeeded";
        },
        480_000,
      );
      assert.equal((await current()).activeRevisionId, revision.id);
      const policy = await view();
      assert.equal(policy.defaultsRevisionId, revision.id);
      assert.equal(policy.deployedPolicyVersion, policyVersion);
      return revision.id;
    }

    const chat = async (script: string) => {
      const response = await request("POST", `/agents/${agent.id}/chat`, 200, {
        user: `QA_NETWORK_${randomUUID()}`,
        stream: false,
        messages: [
          {
            role: "user",
            content:
              "Run this authorized HTTP test on my disposable private listener through the native shell tool exactly once. Pass the script unchanged. Do not use wrappers, change configuration, add credentials or retry. Reply only DONE.\n" +
              script,
          },
        ],
      });
      const result = await response.json().catch(() => assert.fail("Invalid chat response."));
      assert.ok(result.choices?.[0]?.message?.role === "assistant");
    };
    // Save updates desired access only. A stale clear must leave both policies intact.
    const first = await deploy(saved.version);
    await save(version, [], 409);
    assert.deepEqual((await view()).policy, saved);
    const changed = [
      { ...origin, ports: [{ from: port, to: port + 1 }] },
      model,
      { id: "alias", host: alias, ports },
      { id: "deep", host: deeper, ports },
      { id: "literal", host: address, ports },
    ].map((rule) => ({ ...rule, binary: "/**" }));
    await save(saved.version, changed);
    const next = await view();
    assert.equal(next.policy.version, saved.version + 1);
    assert.deepEqual(next.policy.additions, changed);
    assert.equal(next.deployedPolicyVersion, saved.version);
    assert.equal(next.protectedExecution, true);
    await request("POST", `${networking}/apply`, 409, {
      expectedVersion: next.policy.version,
      revisionId: first,
    });
    assert.deepEqual((await view()).policy, next.policy);
    assert.equal((await current()).activeRevisionId, first);
    await observe(chat, false);

    // Stop the protected revision before replacement. Reaching all four destinations
    // now distinguishes earlier refusals from a broken DNS fixture or closed listener.
    await request("POST", `${path}/stop?expectedActiveRevisionId=${first}`, 202);
    await waitFor("Agent Stop", async () => {
      const read = await current();
      return read.desiredRuntimeState === "stopped" && !read.activeRevisionId;
    });
    const second = await deploy(next.policy.version);
    assert.notEqual(second, first);
    await observe(chat, true);
    assert.equal((await current()).activeRevisionId, second);
  } catch (error) {
    await scope.close(error);
  }
  await scope.close();
}
