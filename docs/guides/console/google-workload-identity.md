# Use Vertex AI without a service account key

Use the Kubernetes identity of the OpenClaw Control Plane (OCC) API Pod
to obtain short-lived access tokens. Configure federation once per
Installation. Put the **target Google service account email on the Namespace
Credential Source**, not in Helm. Two teams can share a Model Provider and
use different Google accounts.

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

## Choose the cluster type

### GKE

Enable [Workload Identity Federation for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity).
On Standard clusters, use a node pool with the GKE metadata server enabled.
Set `iam.gke.io/gke-metadata-server-enabled: "true"` under
`controlPlane.nodeSelector` in the Helm values. Omit this selector on Autopilot.
This controls scheduling. OCC does not yet verify which identity the metadata
server supplies. Use an isolated test project without node impersonation grants.
The following principal assumes that the cluster belongs to `PROJECT`.

```bash
POOL="$PROJECT.svc.id.goog"
SUBJECT="ns/$NS/sa/$KSA"
```

Leave `googleWorkloadIdentity.provider` empty. Do not link the API Pod to a
fixed target account. The Google SDK obtains the workload token from the
metadata server. The same namespace and ServiceAccount name in other clusters
in the same pool can identify the same principal. Isolate the test accordingly.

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

The chart mounts the projected token and Google credential configuration in
the API container. Kubernetes rotates the token. Allow the API to reach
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
   Select **Create Source**. OCC requests the first token now. On failure,
   check the issuer, audience, API ServiceAccount subject and impersonation grant.
4. Grant the creator `read` and `operate` on the Source. In **Create Agent**,
   choose the provider and Dedicated OpenClaw. Under **Model credential**,
   select the Source. Choose a model and deploy. Ask
   the Agent to call a tool and check the target identity in Cloud Audit Logs
   with Data Access logging enabled. If inference fails after enrollment, check
   the model, region, account permissions and the Template's exact path.
5. Repeat after [renewal](../../reference/credential-sources.md#request-renewal)
   on the same revision. [Withdraw the Source](../../reference/credential-sources.md#withdraw-a-source-from-an-agent)
   and verify that further requests fail. Remove test grants when finished.
