import { createHash } from "node:crypto";
import type { AgentOptions } from "node:https";
import type {
  Cluster,
  HttpLibrary,
  KubeConfig,
  KubernetesObject,
  KubernetesObjectApi,
  ObservableMiddleware,
  RequestContext,
  ResponseContext,
} from "@kubernetes/client-node";
import { Agent, type buildConnector, type Dispatcher, fetch, ProxyAgent } from "undici";
import {
  currentComputeAbortSignal,
  currentComputeOperationLifetime,
} from "../compute/operation-context.ts";
import type { KubernetesAuthentication } from "./authentication.ts";

type KubernetesSdk = typeof import("@kubernetes/client-node");

type KubernetesClientConfiguration = ReturnType<
  typeof import("@kubernetes/client-node").createConfiguration
>;

type ValidationFailure = (message: string) => Error;

type DispatchWrite = <T>(send: () => Promise<T>) => Promise<T>;
type GuardedCreate = <T extends KubernetesObject>(
  resource: T,
  dispatch: DispatchWrite,
) => Promise<T>;

// Keep ordinary SDK requests unchanged. Only the explicit operation gets a request-local
// transport, because client-node 2.0.2 ignores per-call httpApi when sending a CREATE.
export function createKubernetesObjectClient(
  sdk: KubernetesSdk,
  configuration: KubernetesClientConfiguration,
) {
  return Object.assign(new sdk.KubernetesObjectApi(configuration), {
    createAtDispatch<T extends KubernetesObject>(resource: T, dispatch: DispatchWrite): Promise<T> {
      if (typeof dispatch !== "function") {
        throw new Error("A guarded Kubernetes CREATE requires a dispatch check.");
      }
      const client = new sdk.KubernetesObjectApi({
        ...configuration,
        httpApi: nonRedirectingHttpLibrary(sdk, dispatch),
      });
      return client.create(resource);
    },
  });
}

export function requireGuardedCreate(
  client: KubernetesObjectApi & { createAtDispatch?: GuardedCreate },
) {
  const create = client.createAtDispatch?.bind(client);
  if (!create) {
    throw new Error("The Kubernetes client does not support guarded CREATE.");
  }
  return async <T extends KubernetesObject>(
    resource: T,
    dispatch: <R>(send: () => Promise<R>, stage: "prepare" | "post") => Promise<R>,
  ) => {
    // Wait for the authority transaction to commit before starting SDK discovery.
    // After asynchronous authentication, start the POST under fresh authority.
    await dispatch(async () => {}, "prepare");
    return create(resource, (send) => dispatch(send, "post"));
  };
}

export async function createKubernetesClientConfiguration(
  authentication: KubernetesAuthentication,
  validationFailure: ValidationFailure,
): Promise<{
  readonly sdk: KubernetesSdk;
  readonly clientConfiguration: KubernetesClientConfiguration;
  readonly kubeConfig: import("@kubernetes/client-node").KubeConfig;
  readonly server: string;
}> {
  let sdk: KubernetesSdk;
  try {
    sdk = await import("@kubernetes/client-node");
  } catch {
    throw validationFailure("The Kubernetes client package is unavailable.");
  }

  const configuration = new sdk.KubeConfig();
  reuseRequestDispatcher(configuration);
  if (authentication.mode === "inCluster") {
    configuration.loadFromCluster();
  } else {
    configuration.loadFromFile(authentication.kubeconfigPath);
    const contexts = configuration
      .getContexts()
      .filter((context) => context.name === authentication.context);
    const selected = contexts[0];
    if (contexts.length !== 1 || selected === undefined) {
      throw validationFailure(
        "The kubeconfig must contain exactly one explicitly requested context.",
      );
    }
    if (
      configuration.getClusters().filter((cluster) => cluster.name === selected.cluster).length !==
      1
    ) {
      throw validationFailure("The explicit context must select exactly one Kubernetes cluster.");
    }
    configuration.setCurrentContext(authentication.context);
    if (configuration.getCurrentContext() !== authentication.context) {
      throw validationFailure("The requested Kubernetes context could not be selected.");
    }
  }

  const cluster = configuration.getCurrentCluster();
  if (cluster === null || configuration.getCurrentUser() == null) {
    throw validationFailure("The selected Kubernetes cluster or credential identity is missing.");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(cluster.server);
  } catch {
    throw validationFailure("The selected Kubernetes API server URL is invalid.");
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash ||
    cluster.skipTLSVerify === true
  ) {
    throw validationFailure(
      "The Kubernetes API server must use verified HTTPS and configured trust roots.",
    );
  }

  const cancellationMiddleware: ObservableMiddleware = {
    pre(request: RequestContext) {
      const signal = currentComputeAbortSignal();
      if (signal !== undefined) {
        signal.throwIfAborted();
        request.setSignal(signal);
      }
      return new sdk.Observable(Promise.resolve(request));
    },
    post(response: ResponseContext) {
      return new sdk.Observable(Promise.resolve(response));
    },
  };
  const clientConfiguration = sdk.createConfiguration({
    baseServer: new sdk.ServerConfiguration(cluster.server, {}),
    httpApi: nonRedirectingHttpLibrary(sdk),
    authMethods: { default: configuration },
    middleware: [cancellationMiddleware],
  });
  return { sdk, clientConfiguration, kubeConfig: configuration, server: cluster.server };
}

/**
 * client-node's default HTTP library is undici fetch with redirects followed. A Pod
 * proxy response is written by the Pod, and the API server passes some `Location`
 * values through, so following one could send this client's credential to another
 * API server path, or make it fetch another origin from the controller's network
 * position (finding 1347). The Kubernetes API redirects no request the controller
 * makes (the proxy's trailing-slash 301 needs a bare `/proxy` path), so every client
 * returns a 3xx as received: client-node reports it as an ApiException with that
 * status, and no second request is made.
 */
export function nonRedirectingHttpLibrary(
  sdk: KubernetesSdk,
  dispatch?: DispatchWrite,
): HttpLibrary {
  return sdk.wrapHttpLibrary({
    async send(request) {
      const send = () => {
        const deadline = currentComputeOperationLifetime()?.deadline;
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new DOMException(
            "The Kubernetes request deadline elapsed before dispatch.",
            "TimeoutError",
          );
        }
        const dispatcher = request.getDispatcher();
        return fetch(request.getUrl(), {
          method: request.getHttpMethod().toString(),
          body: request.getBody() ?? null,
          headers: request.getHeaders(),
          signal: request.getSignal() ?? null,
          redirect: "manual",
          ...(dispatcher === undefined ? {} : { dispatcher }),
        });
      };
      const response = await (dispatch && request.getHttpMethod().toString() === "POST"
        ? dispatch(send)
        : send());
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return new sdk.ResponseContext(response.status, headers, {
        text: () => response.text(),
        binary: async () => Buffer.from(await response.arrayBuffer()),
        // undici and the DOM typings disagree on the stream's chunk type; both are Uint8Array.
        stream: () => response.body as ReadableStream<Uint8Array> | null,
      });
    },
  });
}

/** How long a reused API connection may sit idle before the client closes it. */
export type KeepAliveLimits = {
  /** Idle limit when the server sends no `Keep-Alive: timeout` hint. */
  readonly keepAliveTimeout: number;
  /** Upper bound on a server's `Keep-Alive: timeout` hint. */
  readonly keepAliveMaxTimeout: number;
};

/**
 * The client must close an idle connection before the server or a load
 * balancer does, or a request reusing it can race the close and fail with a
 * reset (finding 909). kube-apiserver idles out after 90 s and sends no hint;
 * load balancers use 60-600 s (AWS ALB 60 s, NLB 350 s, GCP 600 s). undici's
 * 4 s default stays, but it trusts a `Keep-Alive: timeout` hint up to 600 s, so
 * one hop could advertise more idle time than another hop allows: cap hints at
 * 30 s, under every limit above.
 */
export const KUBERNETES_KEEP_ALIVE_LIMITS: KeepAliveLimits = Object.freeze({
  keepAliveTimeout: 4_000,
  keepAliveMaxTimeout: 30_000,
});

/** The private KubeConfig method that builds each API request's dispatcher. */
type KubeConfigDispatcherFactory = {
  createDispatcher(cluster: Cluster | null, agentOptions: AgentOptions): Dispatcher | undefined;
};

/**
 * @kubernetes/client-node 2.0.0 builds a new undici Agent for every API request
 * (`applySecurityAuthentication` calls `createDispatcher` each time), so every
 * request opened its own TLS connection, which then idled about four seconds
 * before closing. A busy process held a connection per recent request and paid
 * a TLS handshake for each call (finding 890). This keeps one dispatcher per
 * KubeConfig and reuses it while the TLS material is unchanged. When that
 * material changes (a rotated client certificate or CA), it builds a new
 * dispatcher and closes the old one a few seconds later, once requests that
 * already picked it up have dispatched and finished.
 * Requests use HTTP/1.1, as before 2.0.0: undici would otherwise negotiate
 * HTTP/2 and multiplex every call over one shared connection, and its close
 * does not drain HTTP/2 streams gracefully. Direct and HTTP proxy connections
 * also get KUBERNETES_KEEP_ALIVE_LIMITS. A SOCKS proxy keeps client-node's own
 * dispatcher (its connector is private), so undici's defaults apply there.
 */
export function reuseRequestDispatcher(
  configuration: KubeConfig,
  keepAlive: KeepAliveLimits = KUBERNETES_KEEP_ALIVE_LIMITS,
): void {
  const factory = configuration as unknown as KubeConfigDispatcherFactory;
  if (typeof factory.createDispatcher !== "function") {
    throw new Error("The Kubernetes client no longer exposes its request dispatcher factory.");
  }
  const createLibraryDispatcher = factory.createDispatcher.bind(configuration);
  let current: { readonly fingerprint: string; readonly dispatcher: Dispatcher } | undefined;
  factory.createDispatcher = (cluster, agentOptions) => {
    const options = configuration.createDispatcherOptions(cluster, agentOptions);
    if (options.type === "none") {
      return undefined;
    }
    const fingerprint = dispatcherFingerprint(options);
    if (current?.fingerprint === fingerprint) {
      return current.dispatcher;
    }
    // client-node passes these same connect and TLS options to these
    // constructors; its tls.ConnectionOptions type is only looser about
    // optional fields. undici's ProxyAgent ignores `connect` (no TCP keepalive
    // on the tunnel); it is passed only to mirror client-node.
    const dispatcher =
      options.type === "agent"
        ? new Agent({
            allowH2: false,
            ...keepAlive,
            connect: options.connect as Partial<buildConnector.BuildOptions>,
          })
        : options.type === "proxy"
          ? new ProxyAgent({
              uri: options.uri,
              requestTls: options.requestTls as buildConnector.BuildOptions,
              connect: options.connect as Partial<buildConnector.BuildOptions>,
              allowH2: false,
              ...keepAlive,
            })
          : createLibraryDispatcher(cluster, agentOptions);
    if (dispatcher === undefined) {
      return undefined;
    }
    const previous = current?.dispatcher;
    current = { fingerprint, dispatcher };
    if (previous !== undefined) {
      // A concurrent request may hold the old dispatcher without having
      // dispatched yet; closing it now would fail that request. close() then
      // waits for in-flight requests.
      setTimeout(() => void previous.close().catch(() => undefined), 5_000).unref();
    }
    return dispatcher;
  };
}

/** Hashes dispatcher options, TLS material included, without copying it into a string. */
function dispatcherFingerprint(options: unknown): string {
  const hash = createHash("sha256");
  const visit = (value: unknown): void => {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      hash.update(`b${value.byteLength}:`).update(value);
    } else if (Array.isArray(value)) {
      hash.update(`a${value.length}:`);
      value.forEach(visit);
    } else if (typeof value === "object" && value !== null) {
      for (const [key, entry] of Object.entries(value)) {
        hash.update(`k${key.length}:${key}`);
        visit(entry);
      }
      hash.update("}");
    } else {
      const text = String(value);
      hash.update(`${typeof value}${text.length}:`).update(text);
    }
  };
  visit(options);
  return hash.digest("hex");
}

/**
 * The Kubernetes API server did not answer (connection refused, reset, or timed
 * out). It names only the endpoint so startup logs can say which dependency and
 * address failed without exposing credentials or client error objects.
 */
export class KubernetesApiUnavailableError extends Error {
  readonly host: string;
  readonly port: number;

  constructor(server: string, options?: ErrorOptions) {
    const endpoint = new URL(server);
    const host = endpoint.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = endpoint.port === "" ? 443 : Number(endpoint.port);
    super(`The Kubernetes API server at ${host}:${port} is unreachable.`, options);
    this.name = "KubernetesApiUnavailableError";
    this.host = host;
    this.port = port;
  }
}
