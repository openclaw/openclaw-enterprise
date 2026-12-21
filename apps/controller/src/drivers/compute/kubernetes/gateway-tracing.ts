import type { OpenClawConfigurationDocument } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

import { ConfigurationFailure } from "./failures.ts";

export const GATEWAY_TRACE_CA_FILE = "trace-ca.pem";
export const GATEWAY_TRACE_SETTINGS_FILE = "trace-settings.json";

const PLUGIN = "diagnostics-otel";

export interface GatewayTraceSettings {
  readonly sampleRate: number;
  readonly receiver: {
    readonly namespace: string;
    readonly service: string;
    readonly port: number;
    readonly podLabels: Readonly<Record<string, string>>;
  };
}

export function gatewayTraceAuthority(receiver: GatewayTraceSettings["receiver"]): string {
  return `${receiver.service}.${receiver.namespace}.svc:${receiver.port}`;
}

export function gatewayTraceDocument(
  document: OpenClawConfigurationDocument,
  settings: GatewayTraceSettings | undefined,
): OpenClawConfigurationDocument {
  const diagnostics = asRecord(document.diagnostics);
  const otel = asRecord(diagnostics?.otel);
  if (settings === undefined) {
    if (otel?.enabled !== true) {
      return document;
    }
    return {
      ...document,
      diagnostics: { ...diagnostics, otel: { enabled: false, logs: false } },
    } as OpenClawConfigurationDocument;
  }

  const plugins = asRecord(document.plugins);
  const entries = asRecord(plugins?.entries);
  const deny = plugins?.deny;
  if (plugins?.enabled === false || (Array.isArray(deny) && deny.includes(PLUGIN))) {
    throw new ConfigurationFailure(
      "Installation tracing requires the diagnostics-otel Gateway plugin.",
    );
  }
  const env = asRecord(document.env);
  const envVars = asRecord(env?.vars);
  const withoutOtel = (entries: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(entries).filter(([key]) => !key.toUpperCase().startsWith("OTEL_")),
    );
  const endpoint = `https://${gatewayTraceAuthority(settings.receiver)}/v1/traces`;
  const allow = plugins?.allow;
  return {
    ...document,
    ...(env === undefined
      ? {}
      : {
          env: {
            ...withoutOtel(env),
            ...(envVars === undefined ? {} : { vars: withoutOtel(envVars) }),
          },
        }),
    diagnostics: {
      ...diagnostics,
      enabled: true,
      otel: {
        enabled: true,
        tracesEndpoint: endpoint,
        protocol: "http/protobuf",
        serviceName: "openclaw-gateway",
        traces: true,
        metrics: false,
        logs: false,
        captureContent: false,
        sampleRate: settings.sampleRate,
      },
    },
    plugins: {
      ...plugins,
      ...(Array.isArray(allow) && allow.length > 0
        ? { allow: [...new Set([...allow, PLUGIN])] }
        : {}),
      entries: { ...entries, [PLUGIN]: { enabled: true } },
    },
  } as OpenClawConfigurationDocument;
}
