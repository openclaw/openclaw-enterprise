import type { Namespace } from "../../index.ts";
import { Type, type TProperties, type TSchema } from "typebox";
import {
  NetworkDestinationRuleSchema,
  type NetworkDestinationRule,
} from "../../network-destination.ts";
import type { Driver } from "../index.ts";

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
const probe = {
  exec: object({ command }),
  initialDelaySeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600 })),
  periodSeconds: positive,
  timeoutSeconds: positive,
  failureThreshold: positive,
  successThreshold: positive,
};
const restartProbe = Type.Optional(object({ ...probe, terminationGracePeriodSeconds: positive }));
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
const manifest = {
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
      startupProbe: restartProbe,
      readinessProbe: Type.Optional(object(probe)),
      livenessProbe: restartProbe,
    }),
    8,
  ),
  initContainers: list(object(container), 8),
};
const extension = object({
  id: name,
  inline: Type.String({ minLength: 1, pattern: "^[^\\u0000]*$" }),
});
const descriptor = object({ id: name, sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }) });
export const PlatformManifestSourceSchema = object({
  ...manifest,
  gateway: Type.Optional(object({ ...consumer, extensions: list(extension) })),
});
export const PlatformManifestSchema = object({
  ...manifest,
  gateway: Type.Optional(object({ ...consumer, extensions: list(descriptor) })),
});

export const PlatformRegistrationSchema = object({ id: name, manifestPath: text });
type Frozen<T> = { readonly [K in keyof T]: Frozen<T[K]> };
export type PlatformRegistration = Readonly<Type.Static<typeof PlatformRegistrationSchema>>;
export type GatewayExtension = Readonly<Type.Static<typeof extension>>;
export type GatewayExtensionDescriptor = Readonly<Type.Static<typeof descriptor>>;
export type PlatformManifestSource = Frozen<Type.Static<typeof PlatformManifestSourceSchema>>;
export type PlatformManifest = Frozen<Type.Static<typeof PlatformManifestSchema>>;
export type PlatformConsumer = NonNullable<PlatformManifest["gateway"]>;
export type PlatformContainer = NonNullable<PlatformManifest["sidecars"]>[number];
export type PlatformMount = NonNullable<PlatformConsumer["volumeMounts"]>[number];
export type PlatformVolume = NonNullable<PlatformManifest["volumes"]>[number];

export interface PlatformBinding extends PlatformDriver {
  readonly registration: PlatformRegistration;
  readonly manifest: PlatformManifest;
}

export interface PlatformRevisionContext {
  readonly agentId: string;
  readonly revisionId: string;
  readonly frozen: PlatformSnapshot;
  readonly installationId: string;
  readonly namespace: Readonly<Namespace>;
  readonly registration: PlatformRegistration;
  readonly settings: PlatformManifest;
  readonly signal: AbortSignal;
}

export interface PlatformSnapshot {
  readonly registration: PlatformRegistration;
  readonly id: string;
  readonly implementation: string;
  readonly manifest: PlatformManifest;
  readonly digest: string;
  readonly configMaps: readonly {
    readonly name: string;
    readonly uid: string;
    readonly digest: string;
  }[];
}

export interface GatewayContribution {
  readonly registrationId: string;
  readonly manifest: PlatformManifest;
}

export interface PlatformDriver extends Driver {
  readonly capability: "platform";
  enableRouting(): readonly NetworkDestinationRule[];
  prepareRevision(context: PlatformRevisionContext): GatewayContribution;
}
