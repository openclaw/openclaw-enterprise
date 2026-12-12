import Type, { type Static } from "typebox";

export const gatewayPortSchema = Type.Integer({ minimum: 1, maximum: 65535 });

const domain = Type.Object(
  {
    hostname: Type.Readonly(Type.String()),
    purpose: Type.Readonly(Type.Enum(["sandbox", "channels"])),
  },
  { additionalProperties: false },
);

export const gatewayRoutingSchema = Type.Object(
  {
    hostname: Type.Optional(Type.String()),
    endpointPort: Type.Optional(gatewayPortSchema),
    gatewayName: Type.String(),
    gatewayNamespace: Type.String(),
    envoyNamespace: Type.String(),
    envoyHttpsTargetPort: Type.Optional(gatewayPortSchema),
    public: Type.Optional(
      Type.Object(
        {
          domains: Type.Readonly(Type.Immutable(Type.Array(domain))),
          externalPort: Type.Readonly(Type.Optional(gatewayPortSchema)),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type KubernetesGatewayRoutingOptions = Readonly<Static<typeof gatewayRoutingSchema>>;
