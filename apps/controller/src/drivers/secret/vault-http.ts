import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { createSecureContext } from "node:tls";

import { requireConfiguration } from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { currentComputeAbortSignal } from "../compute/operation-context.ts";
import {
  vaultConfiguration,
  VAULT_PATH_PATTERN,
  type VaultSecretDriverConfiguration,
} from "./vault-configuration.ts";

function validateCertificateBundle(pem: string): void {
  const certificate =
    /\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/y;
  let end = 0;
  let matched = certificate.exec(pem);
  while (matched) {
    new X509Certificate(matched[0].trim());
    end = certificate.lastIndex;
    matched = certificate.exec(pem);
  }
  if (end === 0 || pem.slice(end).trim().length > 0) {
    throw new Error();
  }
}

export class VaultResponseError extends DependencyUnavailableError {
  readonly status: number;
  readonly casConflict: boolean;
  constructor(status: number, casConflict = false) {
    super("Vault private custody request was refused.");
    this.status = status;
    this.casConflict = casConflict;
  }
}

/** No redirects, write retries, backend response text, or authentication details escape this client. */
export class VaultHTTP {
  private readonly configuration: VaultSecretDriverConfiguration;
  private readonly ca: string | undefined;
  private readonly origin: URL;
  private token: { value: string; expiresAt: number } | undefined;
  private login: Promise<string> | undefined;

  private constructor(configuration: VaultSecretDriverConfiguration, ca?: string) {
    this.configuration = configuration;
    this.origin = new URL(configuration.origin);
    this.ca = ca;
  }

  static async create(input: VaultSecretDriverConfiguration): Promise<VaultHTTP> {
    try {
      const configuration = requireConfiguration(vaultConfiguration, input);
      const ca =
        configuration.caFile === undefined
          ? undefined
          : await readFile(configuration.caFile, "utf8");
      if (ca !== undefined) {
        validateCertificateBundle(ca);
      }
      createSecureContext({ minVersion: "TLSv1.2", ...(ca === undefined ? {} : { ca }) });
      return new VaultHTTP(configuration, ca);
    } catch {
      throw new DependencyUnavailableError("Vault private custody TLS configuration is invalid.");
    }
  }

  private async authenticate(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) {
      return this.token.value;
    }
    if (this.login) {
      return this.login;
    }
    // Shared login runs on its own deadline so one departing caller cannot abort login for peers.
    this.login = (async () => {
      try {
        const config = this.configuration.authentication;
        const jwt = (await readFile(config.jwtFile, "utf8")).trim();
        const parts = jwt.split(".");
        if (parts.length !== 3) {
          throw new Error();
        }
        const claims = asRecord(
          JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")),
        );
        const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
        if (!audiences.includes(config.audience)) {
          throw new Error();
        }
        const result = await this.send(
          "POST",
          `auth/${config.mount}/login`,
          {
            role: config.role,
            jwt,
          },
          undefined,
          false,
        );
        const auth = asRecord(result?.auth);
        if (
          typeof auth?.client_token !== "string" ||
          !auth.client_token ||
          typeof auth.lease_duration !== "number" ||
          !Number.isFinite(auth.lease_duration) ||
          auth.lease_duration <= 0
        ) {
          throw new Error();
        }
        this.token = {
          value: auth.client_token,
          expiresAt: Date.now() + auth.lease_duration * 800,
        };
        return this.token.value;
      } catch {
        throw new DependencyUnavailableError("Vault private custody authentication failed.");
      }
    })();
    try {
      return await this.login;
    } finally {
      this.login = undefined;
    }
  }

  async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const token = await this.authenticate();
    try {
      const result = await this.send(method, path, body, token);
      const data = asRecord(result.data);
      if (!data) {
        throw new Error();
      }
      return data;
    } catch (error) {
      if (error instanceof VaultResponseError) {
        if (error.status === 403 && this.token?.value === token) {
          this.token = undefined;
        }
        throw error;
      }
      throw new DependencyUnavailableError("Vault private custody is unavailable.");
    }
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    followCallerSignal = true,
  ): Promise<Record<string, unknown>> {
    if (!VAULT_PATH_PATTERN.test(path)) {
      throw new DependencyUnavailableError("Vault request path is invalid.");
    }
    const parent = followCallerSignal ? currentComputeAbortSignal() : undefined;
    const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(parent ? [parent] : [])]);
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      // Bind credentials to the validated configured origin. A path cannot alter the host,
      // protocol, or port, and the HTTPS client does not follow redirects.
      const req = request(
        {
          protocol: "https:",
          hostname: this.origin.hostname.startsWith("[")
            ? this.origin.hostname.slice(1, -1)
            : this.origin.hostname,
          port: this.origin.port || undefined,
          path: `/v1/${path}`,
          method,
          signal,
          ca: this.ca,
          minVersion: "TLSv1.2",
          rejectUnauthorized: true,
          headers: {
            "Content-Type": "application/json",
            ...(token ? { "X-Vault-Token": token } : {}),
            ...(this.configuration.namespace
              ? { "X-Vault-Namespace": this.configuration.namespace }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 * 1024) {
              res.destroy(new Error("Vault response exceeds the custody limit."));
            } else {
              chunks.push(chunk);
            }
          });
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode !== 200) {
              // Only this KV v2 refusal is a lost CAS. Never propagate Vault error text.
              let casConflict = false;
              if (res.statusCode === 400 && method === "POST") {
                try {
                  const errors = asRecord(
                    JSON.parse(Buffer.concat(chunks).toString("utf8")),
                  )?.errors;
                  casConflict =
                    Array.isArray(errors) &&
                    errors.length === 1 &&
                    errors[0] === "check-and-set parameter did not match the current version";
                } catch {
                  // A non-JSON refusal remains a dependency failure.
                }
              }
              reject(new VaultResponseError(res.statusCode ?? 0, casConflict));
              return;
            }
            try {
              const result = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
              if (!result) {
                throw new Error();
              }
              resolve(result);
            } catch {
              reject(new DependencyUnavailableError("Vault private custody response is invalid."));
            }
          });
        },
      );
      req.on("error", () =>
        reject(new DependencyUnavailableError("Vault private custody request failed.")),
      );
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
}
