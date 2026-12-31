import { containsInlineCredential } from "../inline-credential.ts";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import {
  PlatformManifestSchema,
  PlatformManifestSourceSchema,
  PlatformRegistrationSchema,
  normalizeNetworkDestinationRules,
  type PlatformConsumer,
  type PlatformDriver,
  type PlatformManifest,
  type PlatformRegistration,
  type PlatformRevisionContext,
  type GatewayContribution,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { parseDocument } from "yaml";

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
  requireValid(Check(PlatformManifestSchema, input));
  requireValid(!containsInlineCredential(input));
  const manifest = input;
  const sidecars = manifest.sidecars ?? [];
  const processes = [...(manifest.initContainers ?? []), ...sidecars];
  const volumes = manifest.volumes ?? [];
  const consumers = [...processes, ...(manifest.gateway ? [manifest.gateway] : [])];
  distinct((manifest.gateway?.extensions ?? []).map(({ id }) => id));
  distinct(volumes.map((v) => v.name));
  distinct(processes.map((p) => p.name));
  for (const process of processes) {
    requireValid(process.command === undefined || process.command[0]);
  }
  for (const process of sidecars) {
    requireValid(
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

export type LookupGatewayExtension = (
  registrationId: string,
  extensionId: string,
  sha256: string,
) => string | undefined;

export class KubernetesManifestPlatformDriver implements PlatformDriver {
  readonly capability = "platform";
  readonly implementation = "kubernetes-manifest-v1";
  readonly id: string;
  readonly registration: PlatformRegistration;
  readonly manifest: PlatformManifest;
  readonly #extensions = new Map<string, { inline: string; sha256: string }>();

  constructor(registration: PlatformRegistration) {
    requireValid(
      Check(PlatformRegistrationSchema, registration) && isAbsolute(registration.manifestPath),
    );
    this.id = registration.id;
    this.registration = immutableCopy(registration);
    try {
      const fd = openSync(registration.manifestPath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        requireValid(stat.isFile() && !(stat.mode & 0o022) && stat.size <= 262144);
        requireValid(stat.uid === 0 || stat.uid === process.getuid?.());
        const bytes = readFileSync(fd);
        requireValid(bytes.length <= 262144);
        const yaml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const doc = parseDocument(yaml, { uniqueKeys: true, strict: true });
        requireValid(!doc.errors.length && !doc.warnings.length);
        const source: unknown = doc.toJS({ maxAliasCount: 0 });
        requireValid(Check(PlatformManifestSourceSchema, source));
        const extensions = source.gateway?.extensions?.map(({ id, inline }) => {
          requireValid(inline.trim() && inline.isWellFormed() && !containsInlineCredential(inline));
          const sha256 = createHash("sha256").update(inline, "utf8").digest("hex");
          this.#extensions.set(id, { inline, sha256 });
          return { id, sha256 };
        });
        this.manifest = validateManifest(
          extensions ? { ...source, gateway: { ...source.gateway, extensions } } : source,
        );
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Error(`Cannot load Platform manifest for ${this.id}.`);
    }
  }

  lookupGatewayExtension(extensionId: string, sha256: string): string | undefined {
    const entry = this.#extensions.get(extensionId);
    return entry?.sha256 === sha256 ? entry.inline : undefined;
  }

  enableRouting() {
    return this.manifest.destinations ?? [];
  }

  prepareRevision(context: PlatformRevisionContext): GatewayContribution {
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
}
