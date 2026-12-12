import assert from "node:assert/strict";
import test from "node:test";
import {
  KubernetesChannelEgress,
  type PreparedChannelRouting,
} from "../../apps/controller/src/drivers/compute/kubernetes/channel-egress.ts";
import {
  channelEgressOptions,
  installChannelFleet,
  observeChannelFleet,
} from "../helpers/channel-egress.ts";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";

type EgressRequest = ConstructorParameters<typeof KubernetesChannelEgress>[1];
type ObjectApi = Parameters<Parameters<EgressRequest>[0]>[0];

const bindingAnnotation = "openclaw.dev/channel-egress-binding";

test(
  "a channel listener cannot be reassigned until Envoy finishes draining its old chain",
  { timeout: 5_000 },
  async (t) => {
    const options = {
      ...channelEgressOptions,
      listenerPortEnd: channelEgressOptions.listenerPortStart,
    };
    const { revision, namespace, objects, clients, records } = workspaceSetupFixture(false);
    installChannelFleet(options, { objects, clients });
    const request: EgressRequest = (operation) =>
      operation(clients.objects as unknown as ObjectApi);
    const egress = new KubernetesChannelEgress(options, request);
    const slot = () => [...objects.values()].find((object) => object.kind === "EnvoyPatchPolicy");
    let draining = false;
    let releaseDrain = false;
    const observed = Promise.withResolvers<void>();
    observeChannelFleet(
      t,
      options,
      () => slot()?.spec,
      () => {
        if (!draining || releaseDrain) {
          return false;
        }
        observed.resolve();
        return true;
      },
    );
    const routing = (): PreparedChannelRouting => ({
      providers: [],
      drivers: [],
      destinations: [],
    });
    const signal = new AbortController().signal;
    const first = routing();
    await egress.prepare(revision, namespace, first, undefined, signal);
    assert.equal(first.binding?.port, options.listenerPortStart);

    draining = true;
    const retirement = egress.retire(revision);
    try {
      await observed.promise;
      const held = JSON.parse(slot()!.metadata.annotations![bindingAnnotation]!);
      assert.equal(held.state, "revoking");
      const writesBeforeCandidate = records.length;
      const candidate = { ...revision, id: "candidate-revision", agentId: "candidate-agent" };
      await assert.rejects(
        egress.prepare(candidate, namespace, routing(), undefined, signal),
        /listener capacity is exhausted/,
      );
      assert.equal(JSON.parse(slot()!.metadata.annotations![bindingAnnotation]!).state, "revoking");
      assert.equal(
        records.length,
        writesBeforeCandidate,
        "a capacity refusal must not replace the held slot",
      );

      releaseDrain = true;
      await retirement;
      assert.equal(slot()!.metadata.annotations![bindingAnnotation], "idle");
      const replacement = routing();
      await egress.prepare(candidate, namespace, replacement, undefined, signal);
      assert.equal(replacement.binding?.port, first.binding?.port);
      assert.notEqual(replacement.binding?.id, first.binding?.id);
    } finally {
      releaseDrain = true;
      await retirement;
    }
  },
);
