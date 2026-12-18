import { Compute, GoogleAuth, IdentityPoolClient, Impersonated } from "google-auth-library";
import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { raceAbortSignal } from "@openclaw-enterprise/utils";

const scopes = ["https://www.googleapis.com/auth/cloud-platform"];
const workload = new GoogleAuth({ scopes });

/** ADC authenticates the API Pod. Only the target account token enters Source custody. */
export async function issueGoogleAccessToken(serviceAccountEmail: string, signal: AbortSignal) {
  // Impersonated interpolates the principal into the IAM Credentials request path.
  if (
    !/^[a-z0-9][-a-z0-9.]*@[a-z0-9][-a-z0-9.]*[.]gserviceaccount[.]com$/.test(serviceAccountEmail)
  ) {
    throw new ResourceStateConflictError("Enter a Google service account email.");
  }
  try {
    return await raceAbortSignal(signal, async () => {
      const sourceClient = await workload.getClient();
      // Never fall back to a developer's user credentials or a service account key.
      if (!(sourceClient instanceof Compute || sourceClient instanceof IdentityPoolClient)) {
        throw new Error("Expected workload credentials.");
      }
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
