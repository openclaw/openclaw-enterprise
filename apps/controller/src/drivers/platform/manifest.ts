import { containsInlineCredential } from "../inline-credential.ts";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import {
  NetworkDestinationRuleSchema,
  normalizeNetworkDestinationRules,
  type PlatformConsumer,
  type PlatformDriver,
  type PlatformManifest,
  type PlatformNamespaceContext,
  type PlatformRegistration,
  type PlatformRevisionContext,
  type GatewayContribution,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { Type, type TProperties, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { parseDocument } from "yaml";

const object = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const list = <T extends TSchema>(item: T, maxItems = 32) =>
  Type.Optional(Type.Array(item, { maxItems }));
const name = Type.String({ pattern: "^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$" });
const text = Type.String({ maxLength: 4096, pattern: "^[^\\u0000]*$" });
const relative = Type.String({
  pattern: "^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$",
  maxLength: 240,
});
const variable = Type.String({ pattern: "^[a-zA-Z_][a-zA-Z0-9_]{0,127}$" });
const command = Type.Array(text, { minItems: 1, maxItems: 64 });
const memory = Type.String({ pattern: "^[1-9][0-9]{0,3}(Ki|Mi|Gi)$" });
const positive = Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 }));
const probe = (canRestart: boolean) =>
  Type.Optional(
    object({
      exec: object({ command }),
      ...(canRestart && { terminationGracePeriodSeconds: positive }),
      initialDelaySeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600 })),
      periodSeconds: positive,
      timeoutSeconds: positive,
      failureThreshold: positive,
      successThreshold: positive,
    }),
  );
const consumer = {
  env: list(object({ name: variable, value: text })),
  volumeMounts: list(
    object({
      name,
      mountPath: Type.String({ pattern: "^(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$", maxLength: 240 }),
      readOnly: Type.Optional(Type.Boolean()),
    }),
  ),
};
const container = {
  name,
  image: Type.String({ pattern: "^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$", maxLength: 320 }),
  command: Type.Optional(command),
  args: list(text, 64),
  ...consumer,
  resources: Type.Optional(
    object({ limits: object({ cpu: Type.String({ pattern: "^[1-9][0-9]{0,3}m?$" }), memory }) }),
  ),
};
const schema = object({
  version: Type.Literal(1),
  destinations: list(NetworkDestinationRuleSchema, 128),
  volumes: list(
    Type.Union([
      object({ name, emptyDir: object({ medium: Type.Literal("Memory"), sizeLimit: memory }) }),
      object({
        name,
        configMap: object({
          name: Type.String({ pattern: "^[a-z0-9][a-z0-9.-]*$", maxLength: 253 }),
        }),
      }),
      object({
        name,
        projected: object({
          sources: Type.Tuple([
            object({
              serviceAccountToken: object({
                audience: Type.String({ minLength: 1, maxLength: 256, pattern: "^[!-~]+$" }),
                expirationSeconds: Type.Integer({ minimum: 600, maximum: 86400 }),
                path: relative,
              }),
            }),
          ]),
        }),
      }),
    ]),
  ),
  sidecars: list(
    object({
      ...container,
      startupProbe: probe(true),
      readinessProbe: probe(false),
      livenessProbe: probe(true),
    }),
    8,
  ),
  initContainers: list(object(container), 8),
  gateway: Type.Optional(object(consumer)),
  podLabels: Type.Optional(Type.Record(Type.String(), Type.String({ maxLength: 63 }))),
});

function requireValid(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error("Invalid Platform manifest or conflicting runtime settings.");
  }
}

function distinct(values: readonly string[]) {
  requireValid(new Set(values).size === values.length);
}

export function checkConsumer(consumer: PlatformConsumer) {
  const paths: string[] = [];
  for (const { mountPath } of consumer.volumeMounts ?? []) {
    requireValid(
      !paths.some(
        (path) =>
          path === mountPath ||
          path.startsWith(mountPath + "/") ||
          mountPath.startsWith(path + "/"),
      ),
    );
    paths.push(mountPath);
  }
  distinct((consumer.env ?? []).map(({ name }) => name));
}

function checkVariable(name: string) {
  requireValid(
    !/^(?:APP_|OPENAI_|OTEL_|NPM_|PNPM_|CREDSD_|GH_|TLS_|TMPDIR$|SHELLOPTS$|LD_|DYLD_|NODE_|CODEX_|OPENCLAW_|OCC_|OCE_|KUBERNETES_|BASH_|PYTHON|GIT_|SSL_CERT_|.*PROXY$|PATH$|HOME$|ENV$|SHELL$|IFS$|.*(?:PASSWORD|API_KEY|PRIVATE_KEY|TOKEN|SECRET|CREDENTIALS?)$)/i.test(
      name,
    ),
  );
}

export function validateManifest(input: unknown): PlatformManifest {
  requireValid(Check(schema, input));
  requireValid(!containsInlineCredential(input));
  const manifest = input as PlatformManifest;
  const sidecars = manifest.sidecars ?? [];
  const processes = [...(manifest.initContainers ?? []), ...sidecars];
  const volumes = manifest.volumes ?? [];
  const consumers = [...processes, ...(manifest.gateway ? [manifest.gateway] : [])];
  distinct(volumes.map((v) => v.name));
  distinct(processes.map((p) => p.name));
  for (const process of processes) {
    requireValid(
      (process.command === undefined || process.command[0]) &&
        (process.startupProbe?.successThreshold ?? 1) === 1 &&
        (process.livenessProbe?.successThreshold ?? 1) === 1,
    );
  }
  for (const consumer of consumers) {
    checkConsumer(consumer);
    for (const { name, value } of consumer.env ?? []) {
      checkVariable(name);
      requireValid(!value.includes("$("));
    }
    for (const mount of consumer.volumeMounts ?? []) {
      const volume = volumes.find((v) => v.name === mount.name);
      requireValid(
        volume && (mount.readOnly || (consumer !== manifest.gateway && "emptyDir" in volume)),
      );
      requireValid(
        !/^\/(?:app|proc|sys|dev|bin|sbin|usr|lib\d*|home|root|tmp|var|runtime-state|runtime-temporary|sandbox|gateway-state|harness-workspace-state)(?:\/|$)/.test(
          mount.mountPath,
        ),
      );
      requireValid(
        !/^\/(?:etc|run)(?:$|\/(?:secrets|openclaw[^/]*|oce[^/]*|ld[^/]*|passwd|shadow|group|hosts|hostname|resolv.conf|ssl|nsswitch.conf|alternatives)(?:\/|$))/.test(
          mount.mountPath,
        ),
      );
    }
  }
  for (const volume of volumes) {
    if (!("projected" in volume)) {
      continue;
    }
    const readers = consumers.flatMap((c) =>
      (c.volumeMounts ?? []).filter((m) => m.name === volume.name).map(() => c),
    );
    const reader = sidecars.find((c) => c === readers[0]);
    requireValid(readers.length === 1 && reader);
    requireValid(
      !/kubernetes|openclaw|^oce$|^occ$/i.test(
        volume.projected.sources[0].serviceAccountToken.audience,
      ),
    );
  }
  return immutableCopy({
    ...manifest,
    destinations: normalizeNetworkDestinationRules(manifest.destinations ?? []),
  });
}

export function digest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item: unknown) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          return Object.fromEntries(
            Object.entries(item).sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
          );
        }
        return item;
      }),
    )
    .digest("hex");
}

export class KubernetesManifestPlatformDriver implements PlatformDriver {
  readonly capability = "platform";
  readonly implementation = "kubernetes-manifest-v1";
  readonly id: string;
  readonly registration: PlatformRegistration;
  readonly manifest: PlatformManifest;

  constructor(registration: PlatformRegistration) {
    requireValid(
      Check(object({ id: name, manifestPath: text }), registration) &&
        isAbsolute(registration.manifestPath),
    );
    this.id = registration.id;
    this.registration = immutableCopy(registration);
    try {
      const fd = openSync(registration.manifestPath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        requireValid(stat.isFile() && !(stat.mode & 0o022) && stat.size <= 262144);
        requireValid(stat.uid === 0 || stat.uid === process.getuid?.());
        const doc = parseDocument(readFileSync(fd, "utf8"), { uniqueKeys: true, strict: true });
        requireValid(!doc.errors.length && !doc.warnings.length);
        this.manifest = validateManifest(doc.toJS({ maxAliasCount: 0 }));
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Error(`Cannot load Platform manifest for ${this.id}.`);
    }
  }

  enableRouting() {
    return this.manifest.destinations ?? [];
  }

  async ensureNamespace(context: PlatformNamespaceContext) {
    context.signal.throwIfAborted();
    requireValid(context.registration.id === this.id);
  }

  async prepareRevision(context: PlatformRevisionContext): Promise<GatewayContribution> {
    context.signal.throwIfAborted();
    const { frozen } = context;
    requireValid(
      frozen.id === this.id &&
        frozen.implementation === this.implementation &&
        digest(frozen.manifest) === frozen.digest,
    );
    const manifest = validateManifest(frozen.manifest);
    return {
      registrationId: this.id,
      manifest,
    };
  }

  async cleanupRevision(context: PlatformRevisionContext) {
    // Compute owns revision copies. A registration never deletes operator assets.
    context.signal.throwIfAborted();
    requireValid(context.frozen.id === this.id);
  }

  async deleteNamespace(context: PlatformNamespaceContext) {
    context.signal.throwIfAborted();
    requireValid(context.registration.id === this.id);
  }
}
