import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import Type, { type Static } from "typebox";
import { Check } from "typebox/value";

import { asRecord } from "../../packages/utils/src/index.ts";
import { parseProductionChart } from "../helpers/production-chart.ts";
import {
  gatewayRoutingValues,
  render,
  stringNameMessage,
  tooling,
  type ChartRenderOptions,
  type ChartValues,
} from "../helpers/production-chart-network-fixture.ts";
import { findResource } from "../helpers/production-chart-resource.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const envoyProxyDocument = Type.Array(
  Type.Object({
    kind: Type.String(),
    metadata: Type.Object({ name: Type.String() }),
    spec: Type.Optional(Type.Unknown()),
  }),
);
const envoyProxySpec = Type.Object({
  provider: Type.Object({
    type: Type.Literal("Kubernetes"),
    kubernetes: Type.Object({
      envoyDeployment: Type.Optional(
        Type.Object({
          replicas: Type.Optional(Type.Number()),
          container: Type.Optional(Type.Object({ image: Type.String() })),
          pod: Type.Optional(
            Type.Object({ nodeSelector: Type.Record(Type.String(), Type.String()) }),
          ),
        }),
      ),
      envoyService: Type.Object({
        name: Type.Optional(Type.String()),
        type: Type.String(),
      }),
    }),
  }),
});

type EnvoyProxySpec = Static<typeof envoyProxySpec>;

const gatewayName = "oce-agent-gateways";
const validDigest = "c".repeat(64);
const pinnedEnvoyImage = `docker.io/envoyproxy/envoy:distroless-v1.36.6@sha256:${validDigest}`;

async function renderEnvoyProxy(
  overrides: ChartValues = {},
  options: ChartRenderOptions = {},
  name = gatewayName,
): Promise<EnvoyProxySpec> {
  const rendered: unknown = await parseProductionChart((await render(overrides, options)).stdout);
  assert.ok(Check(envoyProxyDocument, rendered), "Expected named Kubernetes resources from Helm");
  const resource = findResource(rendered, "EnvoyProxy", name);
  assert.ok(resource, `Expected Helm to render EnvoyProxy/${name}`);
  assert.ok(Check(envoyProxySpec, resource.spec), `Unexpected EnvoyProxy spec for ${name}`);
  return resource.spec;
}

function helmRefusal(...messages: readonly string[]) {
  return (error: unknown): boolean => {
    const failure = asRecord(error);
    const stderr = failure?.stderr;
    return (
      typeof failure?.code === "number" &&
      failure.code !== 0 &&
      typeof stderr === "string" &&
      messages.every((message) => stderr.includes(message))
    );
  };
}

test(
  "gatewayRouting.envoyImage renders all nodeSelector and image combinations on EnvoyProxy",
  tooling,
  async () => {
    // Default empty envoyImage with no controlPlane.nodeSelector omits envoyDeployment entirely.
    const neither = await renderEnvoyProxy(gatewayRoutingValues);
    assert.equal(neither.provider.kubernetes.envoyDeployment, undefined);
    assert.equal(neither.provider.kubernetes.envoyService.type, "ClusterIP");

    // Explicit empty string or null override also leaves envoyDeployment omitted.
    const emptyString = await renderEnvoyProxy(gatewayRoutingValues, {
      strings: { "gatewayRouting.envoyImage": "" },
    });
    assert.equal(emptyString.provider.kubernetes.envoyDeployment, undefined);

    const nullOverride = await renderEnvoyProxy({
      ...gatewayRoutingValues,
      "gatewayRouting.envoyImage": null,
    });
    assert.equal(nullOverride.provider.kubernetes.envoyDeployment, undefined);

    // Only controlPlane.nodeSelector renders pod.nodeSelector without container.
    const selectorOnly = await renderEnvoyProxy({
      ...gatewayRoutingValues,
      "controlPlane.nodeSelector.oce-role": "control",
    });
    assert.deepEqual(selectorOnly.provider.kubernetes.envoyDeployment, {
      pod: { nodeSelector: { "oce-role": "control" } },
    });

    // Only gatewayRouting.envoyImage renders container.image without pod.
    const imageOnly = await renderEnvoyProxy({
      ...gatewayRoutingValues,
      "gatewayRouting.envoyImage": pinnedEnvoyImage,
    });
    assert.deepEqual(imageOnly.provider.kubernetes.envoyDeployment, {
      container: { image: pinnedEnvoyImage },
    });

    // Both controlPlane.nodeSelector and gatewayRouting.envoyImage render side by side cleanly.
    const both = await renderEnvoyProxy({
      ...gatewayRoutingValues,
      "controlPlane.nodeSelector.oce-role": "control",
      "gatewayRouting.envoyImage": pinnedEnvoyImage,
    });
    assert.deepEqual(both.provider.kubernetes.envoyDeployment, {
      container: { image: pinnedEnvoyImage },
      pod: { nodeSelector: { "oce-role": "control" } },
    });
  },
);

test(
  "gatewayRouting.envoyImage enforces immutable SHA-256 digests and string types",
  tooling,
  async (t) => {
    const validImages = [
      pinnedEnvoyImage,
      `envoyproxy/envoy@sha256:${validDigest}`,
      `registry.example.invalid:5000/mirror/envoy:v1.36.6@sha256:${validDigest}`,
    ];
    for (const image of validImages) {
      const spec = await renderEnvoyProxy({
        ...gatewayRoutingValues,
        "gatewayRouting.envoyImage": image,
      });
      assert.equal(spec.provider.kubernetes.envoyDeployment?.container?.image, image);
    }

    const mutableOrMalformed = [
      "envoyproxy/envoy:v1.36.6",
      "docker.io/envoyproxy/envoy:distroless-v1.36.6",
      "docker.io/envoyproxy/envoy:latest",
      `docker.io/envoyproxy/envoy@sha256:${"c".repeat(63)}`,
      `docker.io/envoyproxy/envoy@sha256:${"C".repeat(64)}`,
      "   ",
    ];
    for (const image of mutableOrMalformed) {
      await assert.rejects(
        render(gatewayRoutingValues, { strings: { "gatewayRouting.envoyImage": image } }),
        helmRefusal(
          "gatewayRouting.envoyImage must be an approved immutable SHA-256 image reference",
        ),
        image,
      );
    }

    await assert.rejects(
      render(gatewayRoutingValues, {
        strings: {
          "gatewayRouting.envoyImage": `docker.io/EnvoyProxy/envoy:distroless-v1.36.6@sha256:${validDigest}`,
        },
      }),
      helmRefusal("gatewayRouting.envoyImage repository path must be lowercase"),
    );

    // YAML booleans, numbers, maps, and lists must fail as non-strings rather than
    // being coerced or silently skipped when falsy (false, 0, {}, []).
    const directory = await temporaryDirectory(t, "occ-envoy-image-types-");
    const nonStringYamls: readonly (readonly [string, string])[] = [
      ["boolean-true", "gatewayRouting:\n  envoyImage: true\n"],
      ["boolean-false", "gatewayRouting:\n  envoyImage: false\n"],
      ["integer", "gatewayRouting:\n  envoyImage: 123\n"],
      ["zero", "gatewayRouting:\n  envoyImage: 0\n"],
      ["empty-map", "gatewayRouting:\n  envoyImage: {}\n"],
      ["empty-list", "gatewayRouting:\n  envoyImage: []\n"],
    ];
    for (const [label, content] of nonStringYamls) {
      const filePath = join(directory, `${label}.yaml`);
      await writeFile(filePath, content, "utf8");
      await assert.rejects(
        render(gatewayRoutingValues, { valuesFiles: [filePath] }),
        helmRefusal(`gatewayRouting.envoyImage ${stringNameMessage}`),
        label,
      );
    }
  },
);

test("channelEgress.image pins the qualified Envoy digest on its EnvoyProxy", tooling, async () => {
  const generated: unknown = JSON.parse(
    await readFile(
      new URL("../../deploy/helm/openclaw-enterprise/files/channel-egress.json", import.meta.url),
      "utf8",
    ),
  );
  const qualifiedImage = asRecord(generated)?.image;
  assert.equal(typeof qualifiedImage, "string");

  const spec = await renderEnvoyProxy(
    {
      "channelEgress.enabled": "true",
      "channelEgress.excludedCidrs[0]": "10.42.0.0/16",
    },
    {},
    "openclaw-channel-egress",
  );
  assert.equal(spec.provider.kubernetes.envoyDeployment?.container?.image, qualifiedImage);

  await assert.rejects(
    render({
      "channelEgress.enabled": "true",
      "channelEgress.excludedCidrs[0]": "10.42.0.0/16",
      "channelEgress.image": "envoyproxy/envoy:v1.36.6",
    }),
    helmRefusal("channelEgress.image must select the qualified Envoy digest"),
  );
});
