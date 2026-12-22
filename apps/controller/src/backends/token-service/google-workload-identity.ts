import { Compute, gcpMetadata, IdentityPoolClient, Impersonated } from "google-auth-library";
import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { raceAbortSignal } from "@openclaw-enterprise/utils";

const scopes = ["https://www.googleapis.com/auth/cloud-platform"];

export type ReadGoogleIdentity = () => "gke" | { provider: string; file: string };

// Do not let ADC discovery or an earlier cached client select a different source.
async function workloadClient(readIdentity: ReadGoogleIdentity | undefined) {
  if (!readIdentity) {
    throw new Error("Missing workload identity.");
  }
  const source = readIdentity();
  if (source !== "gke") {
    return new IdentityPoolClient({
      audience: "//iam.googleapis.com/" + source.provider,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: "https://sts.googleapis.com/v1/token",
      credential_source: { file: source.file },
      scopes,
    });
  }
  // Compute also accepts node credentials. Direct GKE federation reports
  // the project's workload pool here, not a Google service account email.
  const [project, account] = await Promise.all([
    gcpMetadata.project("project-id"),
    gcpMetadata.instance("service-accounts/default/email"),
  ]);
  if (typeof project !== "string" || !project || account !== project + ".svc.id.goog") {
    throw new Error("Expected direct GKE workload federation.");
  }
  return new Compute({ scopes });
}

/** Only the target account token enters Source custody. */
export async function issueGoogleAccessToken(
  serviceAccountEmail: string,
  signal: AbortSignal,
  readIdentity: ReadGoogleIdentity | undefined,
) {
  // Impersonated interpolates the principal into the IAM Credentials request path.
  if (
    !/^[a-z0-9][-a-z0-9.]*@[a-z0-9][-a-z0-9.]*[.]gserviceaccount[.]com$/.test(serviceAccountEmail)
  ) {
    throw new ResourceStateConflictError("Enter a Google service account email.");
  }
  try {
    return await raceAbortSignal(signal, async () => {
      const sourceClient = await workloadClient(readIdentity);
      signal.throwIfAborted();
      const client = new Impersonated({
        sourceClient,
        targetPrincipal: serviceAccountEmail,
        targetScopes: scopes,
      });
      const { token } = await client.getAccessToken();
      const expiry = client.credentials.expiry_date;
      if (!token || !expiry || expiry <= Date.now()) {
        throw new Error("Invalid access token.");
      }
      return {
        accessToken: token,
        expiresAt: new Date(expiry).toISOString(),
        grantedScopes: scopes,
      };
    });
  } catch {
    signal.throwIfAborted();
    // SDK errors can contain Authorization headers and the projected subject token.
    throw new DependencyUnavailableError(
      "Google token issuance failed. Check workload identity and the target service account's impersonation grant.",
    );
  }
}
