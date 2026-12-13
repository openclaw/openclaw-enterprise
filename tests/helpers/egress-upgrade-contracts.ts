export type ConnectedApi = (method: string, path: string, body?: unknown) => Promise<unknown>;

type ResourceOwnership = {
  pendingCreate?: { kind: string; name?: string | undefined };
  pendingDeploy?: { agentId: string; path: string };
  resources: { kind: string; id: string; name?: string | undefined }[];
};

export type ConnectedApiOperation = {
  operationId: string;
  method: string;
  phase: string;
  outcome: string;
  status: number | null;
  code: string | null;
  requestId: string | null;
};

export type ConnectedEvidenceLedger = ResourceOwnership & {
  runId: string;
  startedAt: string;
  oceCommit?: string | undefined;
  harnessCommit?: string | undefined;
  supplierCommit?: string | undefined;
  images: Partial<ConnectedStackInputs["images"]>;
  controllerUpgrade?: ConnectedStackInputs["controllerUpgrade"];
  namespaceId?: string | undefined;
  apiOperations: ConnectedApiOperation[];
  lastApi?: ConnectedApiOperation;
  phases: { phase: string; at: string; [field: string]: unknown }[];
  failure?: Parameters<
    NonNullable<Parameters<typeof import("./egress-connected-failure.ts").safeConnectedFailure>[2]>
  >[0];
  gatewayExecTarget?: { phase: string; outcome: string };
  cleanup: "pending" | "complete" | "incomplete";
};

/** Manifest fields used to observe an already installed connected stack. */
export type ConnectedStackInputs = {
  apiOrigin: string;
  namespaceId: string;
  model: string;
  kubeconfigPath: string;
  kubernetesContext: string;
  controllerNamespace: string;
  controllerSelector: unknown;
  openShellGatewayNamespace: string;
  openShellGatewaySelector: unknown;
  oceCommit: string;
  harnessCommit: string;
  supplierCommit: string;
  images: Record<
    "agent" | "controller" | "gateway" | "openShellGateway" | "sandbox" | "supervisor",
    string
  >;
  provider: {
    origin: string;
    bindHost: string;
    bindPort: number;
    certificatePath: string;
    privateKeyPath: string;
  };
  openShellBackend: {
    endpoint: string;
    rootCertificatePath: string;
    auth:
      | { mode: "bearerTokenFile"; path: string }
      | { mode: "mtls"; certificatePath: string; privateKeyPath: string };
  };
  authorityProfile?: "fresh-whole-execution";
  credentialConnector?: {
    path: string;
    image: string;
    sha256: string;
    verification: "operator-verified-image-executable";
  };
  controllerUpgrade?: { fromCommit: string; fromImage: string; timeoutMs: number };
};
