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
| Other Kubernetes | Set the OIDC provider resource name. | The API reads its projected token and exchanges it with the configured provider.       |

If the projected token is missing or Google rejects it, OCC does not try GKE.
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

Outside GKE, Helm gives only the API container the provider name and a
projected ServiceAccount token. Kubernetes rotates the token. OCC builds the
Google client from these inputs. Do not supply a Google credentials file.

Allow the API to reach Google IAM Credentials and either the GKE metadata
server or Google Security Token Service. The Worker needs no impersonation grant.

## Set up the Model Provider and credential

As an Installation administrator:

1. Open **Model providers → Add model provider → Presets → Google Vertex AI**.
   Enter the project ID and location, then select **Apply preset**.
   The preset sets the URL and **OpenAI Chat Completions**. It does not
   choose how the Agent authenticates.
2. Select an existing **Google workload identity** Connection Template or
   select **Create connection template**. For a new Template, change
   **Authentication method** from **Static Template** to **Google workload
   identity**. Check the inference POST before you select **Create template**.
   For `global`, the request is:

   ```text
   POST https://aiplatform.googleapis.com/v1/projects/PROJECT_ID/locations/global/endpoints/openapi/chat/completions
   ```

3. Keep **Specific models** and leave discovery off. Vertex lists publisher
   models separately. Check the full ID and token limits for each model your
   project can use, for example `google/gemini-3.1-flash-lite`. Select **Save provider**.
4. Open **Credentials** in the Agent's Namespace. Select **Create Credential
   Source** and choose the same Template. Enter a name and the target Google
   service account email in `ACCOUNT`. Select **Create Source**. The Source
   becomes ready when Google issues the first token.
5. Grant the Agent creator `read` and `operate` on the Source. To use another
   account, create a separate Source. You can reuse the provider and Template.

If issuance fails (`503`), check the impersonation grant. On GKE, compare the
[metadata server’s account identifier](https://docs.cloud.google.com/kubernetes-engine/docs/troubleshooting/workload-identity#workloads_fall_back_to_the_node_service_account)
with `POOL`. Elsewhere, check the provider name, projected token audience,
issuer and API ServiceAccount subject. Do not print the token.

## Verify a model turn

1. In **Create Agent**, choose the saved provider and Dedicated OpenClaw.
   Select the Source under **Model credential**, choose a model and deploy.
2. Ask the Agent to run a tool and return its output. Verify that the final
   reply includes the result. A successful tool invocation alone does not
   prove that Vertex accepted the next request. Check the target account in
   Cloud Audit Logs with Data Access logging enabled.
3. Repeat after [renewal](../../reference/credential-sources.md#request-renewal)
   on the same revision. If renewal fails, the previous token works only until
   expiry. Correct the configuration or grant so OCC can retry.
4. [Withdraw the Source](../../reference/credential-sources.md#withdraw-a-source-from-an-agent)
   from the test Agent and verify that further requests fail. Remove test grants
   when finished.

If the Source is ready but inference fails, check the model, location,
target account permissions and the Template’s exact request path. For
renewal or delivery errors, check the API logs for
`access-token.maintenance-failed` and the Source ID.
