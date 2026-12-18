import assert from "node:assert/strict";
import { BlockList } from "node:net";
import { derivePublicOnlyAdditions } from "../../packages/contracts/src/index.ts";
import { openShellAgentNetworkRules } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { openShellEndpointAddresses } from "../../apps/controller/src/drivers/sandbox/openshell/endpoint-addresses.ts";
import test from "node:test";
import {
  addWireService,
  bindWireServer,
  grpc,
  shutdownWireServer,
  type WireRequest,
} from "./openshell-gateway-wire-fixture.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { asRecord } from "../../packages/utils/src/index.ts";

export function registerPolicyCases(): void {
  test("OpenShell policy updates preserve static and L7 constraints and carry fixed scoped CAS receipts", async (t) => {
    // These restrictions must survive decode/re-encode when a network grant is added.
    const policy = {
      version: 1,
      filesystem: { read_only: ["/usr"], read_write: ["/tmp"] },
      process: { run_as_user: "1000", run_as_group: "1000" },
      network_policies: {
        api: {
          name: "api",
          binaries: [{ path: "/usr/bin/python3.11" }],
          endpoints: [
            {
              host: "example.org",
              ports: [443],
              protocol: "rest",
              tls: "NETWORK_TLS_MODE_SKIP",
              enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
              rules: [{ allow: { method: "GET", path: "/status" } }],
              allowed_ips: ["93.184.216.0/24"],
            },
          ],
        },
      },
    };
    const calls: (
      | ["status", WireRequest<"GetSandboxPolicyStatus">]
      | ["update", WireRequest<"UpdateConfig">]
      | ["draft", WireRequest<"GetDraftPolicy">]
    )[] = [];
    const server = new grpc.Server();
    addWireService(server, {
      GetSandbox(call, callback) {
        callback(null, {
          sandbox: {
            metadata: {
              name: call.request.name,
              workspace: call.request.workspace_scope?.workspace,
              resource_version: "9007199254740993",
            },
            spec: { policy },
          },
        });
      },
      GetSandboxPolicyStatus(call, callback) {
        calls.push(["status", call.request]);
        callback(null, {
          revision: { version: 7, status: "POLICY_STATUS_LOADED", policy },
          active_version: 7,
        });
      },
      UpdateConfig(call, callback) {
        calls.push(["update", call.request]);
        callback(null, { version: 8 });
      },
      GetDraftPolicy(call, callback) {
        calls.push(["draft", call.request]);
        callback(null, {
          draft_version: "19",
          chunks: [
            {
              id: "draft-1",
              status: "pending",
              hit_count: 6,
              proposed_rule: policy.network_policies.api,
            },
          ],
        });
      },
    });
    const port = await bindWireServer(server);
    const client = new GrpcOpenShellGatewayClient({ endpoint: `127.0.0.1:${port}` });
    t.after(async () => {
      client.close();
      await shutdownWireServer(server);
    });
    const target = { workspace: "exact-workspace", sandbox: "exact-sandbox" };
    const observed = await client.getSandbox(
      { name: target.sandbox, workspace: target.workspace },
      AbortSignal.timeout(2000),
    );
    assert.ok(observed);
    assert.equal(
      observed.resourceVersion,
      "9007199254740993",
      "sandbox CAS survives without JavaScript numeric rounding",
    );
    const status = await client.getPolicyStatus(target, AbortSignal.timeout(2000));
    assert.equal(status.activeVersion, 7);
    assert.equal(status.state, "POLICY_STATUS_LOADED");
    const model = asRecord(asRecord(status.policy.network_policies)?.api);
    const endpoints: unknown = model?.endpoints;
    assert.ok(Array.isArray(endpoints));
    const statusEndpoint = asRecord((endpoints as readonly unknown[])[0]);
    const [expectedEndpoint] = policy.network_policies.api.endpoints;
    assert.ok(statusEndpoint && expectedEndpoint);
    assert.deepEqual(statusEndpoint.rules, expectedEndpoint.rules);
    assert.deepEqual(statusEndpoint.allowed_ips, ["93.184.216.0/24"]);
    const update = {
      ...target,
      policy: status.policy,
      expectedResourceVersion: "9007199254740993",
      requestId: "79962864-9cdc-4b12-9561-218b42d004b2",
    };
    await client.updatePolicy(update, AbortSignal.timeout(2000));
    await client.updatePolicy(update, AbortSignal.timeout(2000));
    const [, firstUpdate, secondUpdate] = calls;
    assert.ok(firstUpdate?.[0] === "update" && secondUpdate?.[0] === "update");
    assert.deepEqual(
      firstUpdate[1],
      secondUpdate[1],
      "a retry must keep the original CAS version and idempotency UUID",
    );
    assert.equal(firstUpdate[1].expected_resource_version, update.expectedResourceVersion);
    assert.equal(firstUpdate[1].request_id, update.requestId);
    assert.deepEqual(firstUpdate[1].policy, status.policy);
    const drafts = await client.getPolicyDrafts(target, AbortSignal.timeout(2000));
    assert.equal(drafts.version, "19");
    const [chunk] = drafts.chunks;
    assert.ok(chunk);
    assert.equal(chunk.hit_count, 6);
    const draftEndpoints: unknown = asRecord(chunk.proposed_rule)?.endpoints;
    assert.ok(Array.isArray(draftEndpoints));
    const draftEndpoint = asRecord((draftEndpoints as readonly unknown[])[0]);
    assert.ok(draftEndpoint);
    assert.deepEqual(draftEndpoint.rules, expectedEndpoint.rules);
    for (const [, request] of calls) {
      assert.equal(request.sandbox, target.sandbox);
      assert.equal(request.workspace_scope?.workspace, target.workspace);
      assert.equal(
        asRecord(request)?.global,
        undefined,
        "Agent operations never select global policy",
      );
    }
    await assert.rejects(
      client.updatePolicy({ ...update, expectedResourceVersion: "0" }, AbortSignal.timeout(2000)),
      /nonzero/,
    );
    assert.equal(calls.length, 4, "unsafe CAS is refused before provider dispatch");

    // Observe actual protobuf fields, then independently test membership in the
    // transmitted ranges. A missing or changed native list cannot be accepted as loaded.
    const guarded = new GrpcOpenShellGatewayClient({
      endpoint: `127.0.0.1:${port}`,
      sandboxAddresses: openShellEndpointAddresses(["10.42.0.0/16", "89.1.1.12/32"]),
    });
    t.after(() => guarded.close());
    const { allowed_ips: _testRange, ...route } = expectedEndpoint;
    const send = (host: string) =>
      guarded.updatePolicy(
        {
          ...update,
          policy: {
            ...status.policy,
            network_policies: {
              api: { ...policy.network_policies.api, endpoints: [{ ...route, host }] },
            },
          },
        },
        AbortSignal.timeout(2000),
      );
    await assert.rejects(send("10.42.0.10"), /cannot allow this network destination/);
    // One logical rule can exceed the native limit after expansion. Reject before RPC.
    await assert.rejects(
      guarded.updatePolicy(
        {
          ...update,
          policy: {
            network_policies: {
              api: {
                ...policy.network_policies.api,
                endpoints: Array.from({ length: 100 }, (_, index) => ({
                  ...route,
                  host: `service-${index}.example.org`,
                })),
              },
            },
          },
        },
        AbortSignal.timeout(2000),
      ),
      /262144-byte policy limit/,
    );
    assert.equal(calls.length, 4);
    const transmitted = new Map<string, string[]>();
    for (const host of ["example.org", "*.example.org", "10.24.37.66"]) {
      await send(host);
      const sent = calls.at(-1);
      assert.ok(sent?.[0] === "update");
      const current = asRecord(asRecord(sent[1].policy?.network_policies)?.api);
      assert.ok(Array.isArray(current?.endpoints));
      const endpoint = asRecord(current.endpoints[0]);
      const ips = endpoint?.allowed_ips;
      assert.ok(Array.isArray(ips));
      transmitted.set(host, ips);
      if (host === "10.24.37.66") {
        assert.deepEqual(ips, [host]);
        continue;
      }
      const ranges = new BlockList();
      for (const entry of ips) {
        assert.equal(typeof entry, "string");
        const [address, bits] = String(entry).split("/");
        ranges.addSubnet(address!, Number(bits), address!.includes(":") ? "ipv6" : "ipv4");
      }
      assert.equal(ranges.check("10.24.37.66"), host === "example.org");
      assert.equal(ranges.check("fd09::1", "ipv6"), host === "example.org");
      assert.equal(ranges.check("89.1.1.13"), true);
      assert.equal(ranges.check("2606:4700:4700::1111", "ipv6"), true);
      for (const denied of ["10.42.0.10", "89.1.1.12", "127.0.0.1", "169.254.169.254"]) {
        assert.equal(ranges.check(denied), false);
      }
      for (const denied of ["fd00:ec2::254", "::ffff:10.42.0.10", "64:ff9b::a2a:a", "100::1"]) {
        assert.equal(ranges.check(denied, "ipv6"), false);
      }
      if (host === "example.org") {
        expectedEndpoint.allowed_ips = ips;
        const read = await guarded.getPolicyStatus(target, AbortSignal.timeout(2000));
        assert.deepEqual(read.policy, {
          ...status.policy,
          network_policies: { api: { ...policy.network_policies.api, endpoints: [route] } },
        });
        expectedEndpoint.allowed_ips = [];
        // An old creation spec remains usable for exact Stop/Delete ownership. A stopped
        // replacement can compare static fields, but cannot adopt the unverified network.
        const retiring = await guarded.getSandbox(
          { name: target.sandbox, workspace: target.workspace },
          AbortSignal.timeout(2000),
        );
        assert.equal(retiring?.name, target.sandbox);
        assert.equal(retiring?.resourceVersion, update.expectedResourceVersion);
        const retiringPolicy = await guarded.getPolicyStatus(
          target,
          AbortSignal.timeout(2000),
          "replace-stopped",
        );
        assert.equal(retiringPolicy.requiresReplacement, true);
        assert.equal(retiringPolicy.policy.network_policies, undefined);
        assert.deepEqual(retiringPolicy.policy.process, policy.process);
        await assert.rejects(
          guarded.getPolicyStatus(target, AbortSignal.timeout(2000)),
          /destination addresses differ/,
        );
      }
    }

    // The same exact name can have private authority on only one port. Verify
    // the actual wire allowlists against the protected addresses checked above.
    const addition = {
      id: "mixed",
      host: "api.example.org",
      binary: "/**",
      ports: [{ from: 8080, to: 8081 }],
    };
    const scope = derivePublicOnlyAdditions(
      [addition],
      [
        { ...addition, id: "all", host: "*.example.org" },
        { ...addition, id: "private", ports: [{ from: 8080, to: 8080 }] },
      ],
    );
    const mixed = openShellAgentNetworkRules([addition], scope);
    await guarded.updatePolicy(
      { ...update, policy: { ...status.policy, network_policies: mixed } },
      AbortSignal.timeout(2000),
    );
    const sent = calls.at(-1);
    assert.ok(sent?.[0] === "update");
    const limits = Object.values(sent[1].policy?.network_policies ?? {}).flatMap(
      ({ endpoints }) => endpoints ?? [],
    );
    assert.equal(limits.length, 2);
    for (const [port, expected] of [
      [8080, "example.org"],
      [8081, "*.example.org"],
    ] as const) {
      const endpoint = limits.find(({ ports }) => ports?.includes(port));
      assert.equal(endpoint?.host, addition.host);
      assert.deepEqual(endpoint.allowed_ips, transmitted.get(expected));
    }
  });
}
