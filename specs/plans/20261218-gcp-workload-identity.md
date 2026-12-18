---
rfc: ../rfcs/20261218-gcp-workload-identity.md
---

# Deliver Google workload identity for Agent credentials

- **Owner:** stevenlee-oai
- **Scope:** [RFC](../rfcs/20261218-gcp-workload-identity.md) · [Review](https://github.com/openclaw/openclaw-enterprise/pull/8912)
- **Status:** In progress. [#8913](https://github.com/openclaw/openclaw-enterprise/pull/8913) implements the model flow. Direct API and Plugin bindings are proposed in the [amendment](../rfcs/20261218-gcp-workload-identity.md#amendment-use-wif-for-api-requests-and-plugins).

## Delivery

1. **Installation:** Before each exchange, the [issuer](../../apps/controller/src/backends/token-service/google-workload-identity.ts)
   verifies the GKE metadata server reports the cluster project’s workload
   pool. On self-managed clusters, the [chart](../../deploy/helm/openclaw-enterprise/templates/deployments.yaml)
   projects the API ServiceAccount token and supplies the provider name.
   Restrict Google IAM grants to the API ServiceAccount and cluster.
2. **Enrollment:** Register a [Namespace Source](../../docs/reference/credential-sources.md#register-a-source)
   with an immutable target account and Template. Require Installation
   administration before minting. Keep the token out of metadata.
3. **Deployment:** Check the selected Source's Template. A direct binding
   uses its requests. A Plugin can use only the requests it also declares.
   A Model Provider must list the Template and use the approved inference
   route. The API renews
   through [TokenService](../../docs/flows/credential-source-lifecycle.md#issue-and-renew-a-google-access-token).
   The Worker and Credential Proxy consume only the target credential.

## Verification

- The [Helm suite](../../tests/integration/production-kubernetes-packaging.test.mjs)
  checks the API-only projection, provider name and default chart.
- The [staged Agent integration](../../tests/integration/postgres-staged-agent-credential-binding.test.ts)
  exercises PostgreSQL, the API and Google SDK with simulated Google endpoints.
  It checks admission, refused impersonation, the exact request policy and
  scheduled renewal. The API rejects a missing projection and
  simulated node credentials even when the issuer would accept them.
- For AC-1 through AC-3, run the [operator procedure](../../docs/guides/console/google-workload-identity.md)
  on GKE and another Kubernetes cluster. Verify the identity on real requests,
  the direct GKE metadata response, refusal of node credentials and a
  matching ServiceAccount on a second cluster sharing the pool,
  refusal for a second ungranted account, no credentials in the Harness,
  no injection on a different path and live withdrawal. Neither rendering the
  chart nor simulating Google's endpoints proves these outcomes.
