---
rfc: ../rfcs/20261218-gcp-workload-identity.md
---

# Deliver Google workload identity for model credentials

- **Owner:** stevenlee-oai
- **Scope:** [RFC](../rfcs/20261218-gcp-workload-identity.md) · [Review](https://github.com/openclaw/openclaw-enterprise/pull/8912)
- **Status:** Partially implemented. Federation source validation and live Google verification are pending.

## Delivery

1. **Installation:** Configure the API Pod for Application Default Credentials.
   The [chart](../../deploy/helm/openclaw-enterprise/templates/deployments.yaml)
   adds a token projection and external account file only outside GKE.
   **Pending (AC-2):** Verify the configured federation source before issuance
   and renewal. Checking the SDK client type alone cannot exclude node credentials.
2. **Enrollment:** Register a [Namespace Source](../../docs/reference/credential-sources.md#register-a-source)
   with an immutable target account and Template. Require Installation
   administration before minting. Keep the token out of metadata.
3. **Deployment:** Check that the provider lists the selected Source's Template
   and that the Template approves the inference request. The API renews
   through [TokenService](../../docs/flows/credential-source-lifecycle.md#issue-and-renew-a-google-access-token).
   The Worker and Credential Proxy consume only the target credential.

## Verification

- The [Helm suite](../../tests/integration/production-kubernetes-packaging.test.mjs)
  checks API-only projection and the default chart.
- The [staged Agent integration](../../tests/integration/postgres-staged-agent-credential-binding.test.ts)
  exercises PostgreSQL, the API and Google SDK with simulated Google endpoints.
  Check admission, refused impersonation, the exact request policy and scheduled renewal.
- For AC-1 through AC-3, run the [operator procedure](../../docs/guides/console/google-workload-identity.md)
  on GKE and another Kubernetes cluster. Verify the identity on real requests,
  refusal for a second ungranted account, no credentials in the Harness,
  no injection on a different path and live withdrawal. Neither rendering the
  chart nor simulating Google's endpoints proves these outcomes.
