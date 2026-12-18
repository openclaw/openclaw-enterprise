# Use Vertex AI without a service account key

Configure federation once per Installation. The OpenClaw Control Plane
(OCC) API Pod uses its Kubernetes ServiceAccount to obtain short-lived
tokens. Teams can share a Model Provider and Connection Template while
each Namespace Credential Source selects a different **target Google service
account**. These resources do not change with the cluster type.

Use OCC TokenService, OpenShell with Credential Proxy and a runtime with
[Dedicated OpenClaw support](../../reference/harness-execution.md). The operator
configures the cluster. An Installation administrator creates the Source.
The Agent creator needs access to that Source, not permission to impersonate
the service account in Google Cloud.

## Prepare a test project

These commands assume one disposable project for federation and inference.
Set the project ID and the **Kubernetes namespace of the Helm release**.
This is not the Agent's Namespace in OCE. Check the active Kubernetes context
before you read the cluster's issuer.

```bash
PROJECT=your-test-project
NS=oce
KSA=openclaw-enterprise-api
NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
ACCOUNT="oce-vertex@$PROJECT.iam.gserviceaccount.com"

gcloud services enable --project="$PROJECT" iam.googleapis.com \
  iamcredentials.googleapis.com sts.googleapis.com aiplatform.googleapis.com
gcloud iam service-accounts create oce-vertex --project="$PROJECT"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$ACCOUNT" --role=roles/aiplatform.user
```

The Vertex AI User role grants project-wide access for this test. For a
shared project, grant only the permissions needed for your models.

## Configure the API Pod’s identity

OCC selects the source of the API Pod’s identity when it issues or renews a
Google token. It does not detect the cluster type at startup.

| Installation     | `googleWorkloadIdentity.provider`    | What OCC checks before issuance and renewal                                            |
| ---------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| GKE              | Leave empty.                         | The metadata server reports the project’s workload pool, not a node or linked account. |
| Other Kubernetes | Set the OIDC provider resource name. | The mounted Google configuration matches the file Helm generated for that provider.    |

If the configured projection is missing or invalid, OCC does not try GKE.
If metadata is unavailable or does not identify the expected pool, OCC
rejects the exchange. OCC never searches for other credentials. A failed check
blocks Source creation or leaves renewal due for retry.

The Credential Source’s `serviceAccountEmail` names the target to impersonate.
Google IAM decides whether the API ServiceAccount can impersonate that target
and what the target can do in Vertex AI.

### GKE

Enable [Workload Identity Federation for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity).
GKE needs no additional federation settings in Helm. On Standard clusters,
run the API Pod on a node with the GKE metadata server enabled. If only some
node pools enable it, use the existing `controlPlane.nodeSelector` with
`iam.gke.io/gke-metadata-server-enabled: "true"`. Omit this selector on
Autopilot. The following example assumes the cluster belongs to `PROJECT`.

```bash
POOL="$PROJECT.svc.id.goog"
SUBJECT="ns/$NS/sa/$KSA"
```

Do not link the API ServiceAccount to a fixed Google account. Use a
dedicated project for this test. If clusters share a pool, [the same
namespace and ServiceAccount name can identify the same principal](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#identity_sameness).
Restrict each grant to the Installation’s cluster with an IAM condition or use
separate pools. OCC cannot distinguish these clusters by principal alone.

### Other Kubernetes clusters

Use a [workload identity pool and OIDC provider](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-kubernetes)
that trust your cluster. If you have one, use its IDs and verify that it maps
`google.subject` to `assertion.sub` and accepts the provider URL as the audience.
Otherwise, create a dedicated pool for this test:

```bash
POOL=oce-test
PROVIDER=kubernetes
SUBJECT="system:serviceaccount:$NS:$KSA"
ISSUER=$(kubectl get --raw /.well-known/openid-configuration | jq -er .issuer)
kubectl get --raw /openid/v1/jwks > cluster-jwks.json

gcloud iam workload-identity-pools create "$POOL" --project="$PROJECT" \
  --location=global --display-name="OCE test"
gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
  --project="$PROJECT" --location=global --workload-identity-pool="$POOL" \
  --issuer-uri="$ISSUER" --jwk-json-path=cluster-jwks.json \
  --attribute-mapping="google.subject=assertion.sub" \
  --attribute-condition="assertion.sub=='$SUBJECT'"
```

The uploaded keys are public verification keys. Update them when the cluster
rotates its signing keys. Pool members share a subject namespace. Do not let
an unrelated issuer in the pool assert the same subject.

## Grant impersonation and install OCE

For either cluster type, grant the API workload permission on the **target
account**, not the project:

```bash
PRINCIPAL="principal://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/$POOL/subject/$SUBJECT"
gcloud iam service-accounts add-iam-policy-binding "$ACCOUNT" \
  --project="$PROJECT" --role=roles/iam.workloadIdentityUser --member="$PRINCIPAL"
```

Use your normal Installation values. **Outside GKE only**, add this argument
to the Helm installation command:

```bash
--set-string "googleWorkloadIdentity.provider=projects/$NUMBER/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"
```

Outside GKE, Helm mounts the projected token and Google credential configuration
in the API container. Kubernetes rotates the token. Allow the API to reach
Google IAM Credentials and either the GKE metadata server or Google Security
Token Service. The Worker needs no Google impersonation grant.

## Verify a model turn

1. Under **Model providers**, add a provider with **OpenAI Chat Completions**.
   Use the [Vertex AI base URL](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview)
   for your project and region. For example, replace `PROJECT_ID` in
   `https://us-central1-aiplatform.googleapis.com/v1/projects/PROJECT_ID/locations/us-central1/endpoints/openapi`.
2. Create a **Google workload identity** Connection Template in the editor.
   Select it alongside any other accepted Templates. Check the preview for the inference
   `POST` to that host on port 443 at the base path plus `/chat/completions`.
   Choose **Specific models**, clear **Show only models listed for the selected
   credential** and enter an enabled model ID. This tests inference without
   assuming the endpoint implements model discovery.
3. In **Credentials**, select the Agent's Namespace and **Create Credential
   Source**. Choose that Template, enter a name and the email in `ACCOUNT`.
   Select **Create Source**. OCC requests the first token now. If Google
   token issuance fails (`503`), check the impersonation grant. On GKE,
   compare the [metadata server’s
   account identifier](https://docs.cloud.google.com/kubernetes-engine/docs/troubleshooting/workload-identity#workloads_fall_back_to_the_node_service_account)
   with `POOL`. Elsewhere, check the projected configuration, issuer,
   audience and API ServiceAccount subject.
4. Grant the creator `read` and `operate` on the Source. In **Create Agent**,
   choose the provider and Dedicated OpenClaw. Under **Model credential**,
   select the Source. Choose a model and deploy. Ask
   the Agent to call a tool and check the target identity in Cloud Audit Logs
   with Data Access logging enabled. If inference fails after enrollment, check
   the model, region, account permissions and the Template's exact path.
5. Repeat after [renewal](../../reference/credential-sources.md#request-renewal)
   on the same revision. A renewal failure leaves the current token usable
   only until expiry. Correct the configuration or grant so OCC can retry.
   [Withdraw the Source](../../reference/credential-sources.md#withdraw-a-source-from-an-agent)
   and verify that further requests fail. Remove test grants when finished.
