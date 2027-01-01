import { constants, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLocalJWKSet, type JWK, type JSONWebKeySet } from "jose";
import type { WorkloadPeer } from "./workload-certificate.ts";

export type WorkloadTrust = Awaited<ReturnType<typeof loadWorkloadTrust>>;

export async function loadWorkloadTrust(directory: string) {
  const read = (name: string) => readFile(join(directory, name), "utf8");
  const [key, cert, bundle, signing] = await Promise.all([
    read("tls.key"),
    read("tls.crt"),
    read("bundle.json"),
    read("access.key"),
  ]);
  const roots = new Map<string, X509Certificate>();
  const jwtKeys: JWK[] = [];
  for (const jwk of (JSON.parse(bundle) as JSONWebKeySet).keys) {
    if (jwk.use === "x509-svid" && jwk.x5c?.length === 1) {
      const root = new X509Certificate(Buffer.from(jwk.x5c[0]!, "base64"));
      if (!root.ca || !root.checkIssued(root) || !root.verify(root.publicKey)) {
        throw new Error("Invalid workload trust root.");
      }
      roots.set(root.fingerprint256, root);
    } else if (jwk.use === "jwt-svid" && jwk.kid && !jwk.d) {
      jwtKeys.push({ ...jwk, use: "sig" });
    }
  }
  const signer = createPrivateKey(signing);
  if (
    !jwtKeys.length ||
    signer.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
    signer.equals(createPrivateKey(key))
  ) {
    throw new Error("Agent tokens require SPIFFE JWT keys and a separate P-256 signing key.");
  }
  return {
    roots,
    jwtKeys: createLocalJWKSet({ keys: jwtKeys }),
    signer,
    publicKey: createPublicKey(signer),
    context: {
      key,
      cert,
      ca: Array.from(roots.values(), (root) => root.toString()),
      minVersion: "TLSv1.3" as const,
      secureOptions: constants.SSL_OP_NO_TICKET,
    },
  };
}

export function trustedPeer(trust: WorkloadTrust, peer: WorkloadPeer | undefined) {
  const now = Date.now();
  return peer !== undefined && trust.roots.has(peer.root) && now >= peer.from && now < peer.until;
}
