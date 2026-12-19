# Use Vertex AI with Workload Identity Federation

Connect a [Model Provider](../../reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers)
to your existing Vertex AI project. The OpenClaw Control Plane (OCC) API Pod
uses its Kubernetes ServiceAccount to impersonate a Google service account.
OCC renews the short-lived access token for the Agent.

The cluster operator configures federation once per Installation. If the API
Pod can already impersonate the intended service account, [start in the Console](#set-up-the-model-provider-and-credential).

## Before you begin

Google workload identity currently requires OCC TokenService to register the
Credential Source and renew its tokens.

To deploy an Agent, use a [Credential Proxy](../../reference/drivers/credential-proxy.md)
that supports saved Model Providers. OpenShell currently supports this
configuration. This guide uses [Dedicated OpenClaw](../../reference/harness-execution.md).

Gather these values:

| What you need                                              | Where you use it                                                                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kubernetes namespace and ServiceAccount of the OCC API Pod | Identify the workload that can impersonate the Google service account.                                                                              |
| Google service account email                               | Enter this email on the Credential Source in the Agent’s Namespace.                                                                                 |
| Vertex AI project ID, location and model IDs               | Configure the Model Provider. Use models that support [OpenAI Chat Completions](https://docs.cloud.google.com/gemini/platform/models/start/openai). |

The project that owns the workload identity pool can differ from the Vertex AI
project. Use the **pool project’s number** for federation and the **Vertex AI
project ID** in the Console.

## Configure the API Pod’s identity

Use the Kubernetes namespace of your Helm release, not the Agent’s Namespace
in OpenClaw Enterprise. To find the ServiceAccount, substitute your
cluster context and release namespace:

```bash
kubectl --context '<context>' --namespace '<release-namespace>' \
  get deployment openclaw-enterprise-api \
  -o jsonpath='{.spec.template.spec.serviceAccountName}{"\n"}'
```

The chart uses `openclaw-enterprise-api`. Follow the section for your cluster.

### GKE

Use [Workload Identity Federation for Google Kubernetes Engine (GKE)](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity).
Leave `googleWorkloadIdentity.provider` empty. Do not link the Kubernetes
ServiceAccount to a fixed Google service account. OCC selects the target
from the Credential Source.

On Standard clusters, run the API Pod on a node pool with the GKE metadata
server enabled. If only some pools qualify, set
`iam.gke.io/gke-metadata-server-enabled: "true"` under `controlPlane.nodeSelector`.
This selector also applies to other control plane Pods. Omit it on Autopilot.

Use the cluster project’s number and ID to identify the API workload in
Google Cloud Identity and Access Management (IAM):

```text
principal://iam.googleapis.com/projects/CLUSTER_PROJECT_NUMBER/locations/global/workloadIdentityPools/CLUSTER_PROJECT_ID.svc.id.goog/subject/ns/RELEASE_NAMESPACE/sa/openclaw-enterprise-api
```

Clusters in the same pool can [share this identity](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#identity_sameness).
Restrict the impersonation grant to the intended cluster with an IAM condition
or use separate pools.

### Other Kubernetes clusters

Use the [OpenID Connect provider](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-kubernetes)
that trusts your cluster’s issuer. Set its resource name in your existing Helm
values. Replace the placeholders with the pool project number, pool ID and
provider ID:

```yaml
googleWorkloadIdentity:
  provider: projects/POOL_PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID
```

The provider must accept `https://iam.googleapis.com/` followed by that resource
name as the token audience. Use the provider’s mapping for `google.subject` to
identify the API workload. For example, if it maps to `assertion.sub`, the
subject is `system:serviceaccount:RELEASE_NAMESPACE:openclaw-enterprise-api`.
Check that no other issuer in the pool can assert the same subject. Use the
mapped subject in the IAM principal:

```text
principal://iam.googleapis.com/projects/POOL_PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/subject/MAPPED_SUBJECT
```

If you changed the provider, apply your complete values file through your
normal release process. For Helm, use only the [`helm upgrade` step](../deploy/production-installation-changes.md)
with the installed chart. Plan for a brief API interruption while Kubernetes
replaces the Pod. Only the API container receives the projected token.

## Check Google Cloud access

Ask your Google Cloud administrator to confirm both grants:

1. The API workload principal has [Workload Identity User](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-kubernetes)
   (`roles/iam.workloadIdentityUser`) on the **target Google service account**,
   not across the project.
2. The target service account can [invoke the selected models](https://docs.cloud.google.com/gemini/platform/models/access-control)
   in the Vertex AI project.

The API Pod needs access to the IAM Service Account Credentials API and either
the GKE metadata server or Google Security Token Service. OCC checks the
configured identity at issuance and renewal. If federation fails, OCC does not
try another credential.

## Set up the Model Provider and credential

You need Installation administrator access and permission to create Credential
Sources in the Agent’s Namespace. If the provider already lists a matching
**Google workload identity** Template, go to step 4.

1. Open **Model providers → Add model provider → Presets → Google Vertex AI**.
   Enter the Vertex AI project ID and location, then select **Apply preset**.
   The preset fills in the endpoint and selects **OpenAI Chat Completions**.
   It does not select a credential.
2. Select a **Google workload identity** Connection Template that approves
   this endpoint. To create one, select **Create connection template** and
   set **Authentication method** to **Google workload identity**. Check the
   project, location and **POST** method before you select **Create template**.
   For `global`, the request is:

   ```text
   POST https://aiplatform.googleapis.com/v1/projects/VERTEX_PROJECT_ID/locations/global/endpoints/openapi/chat/completions
   ```

3. Keep **Specific models** and leave discovery off. Vertex lists publisher
   models separately. Enter the full IDs your endpoint accepts, such as
   `google/gemini-3.1-flash-lite`. Check the token limits and default model,
   then select **Save provider**.
4. Open **Credentials** in the Agent’s Namespace. Select **Create Credential
   Source** and choose the same Template. Enter a name and the target
   **Google service account email**. Select **Create Source**. The Source
   becomes ready when Google issues the first token.

   If you are creating the Agent yourself, select **Model credential → Add
   new credential…** instead. Choose the Google Template if prompted. The
   form selects the new Source. Discarding the draft does not delete it.

5. Give the Agent creator `read` and `operate` on the Source. To use a different
   service account, create another Source with the same Template. You can reuse
   the Model Provider.

## Verify a model turn

In **Create Agent**, select the saved provider and Dedicated OpenClaw.
Choose the Source under **Model credential**, select a model and deploy.
Send the Agent a request and confirm that it replies. If the Agent uses a
tool, check that the final reply includes the result.

- **Source not created:** Check the service account email and impersonation grant. On GKE,
  the [metadata server](https://docs.cloud.google.com/kubernetes-engine/docs/troubleshooting/workload-identity#workloads_fall_back_to_the_node_service_account)
  must report `CLUSTER_PROJECT_ID.svc.id.goog`, not a service account email. Elsewhere,
  check the provider name, issuer, audience and mapped subject. Do not print the token.
  Correct the problem and select **Create Source** again in the same dialog.
- **Source not confirmed:** OCC might have saved the Source. Check **Credential Sources**
  before you retry.
- **Source ready but inference fails:** Check the model ID, location, target
  account permissions and the Template’s exact request path.
- **Renewal fails:** [Read the Source](../../reference/credential-sources.md#read-and-list-sources)
  and check `status.refresh.expiresAt`. Look for `access-token.maintenance-failed`
  and the Source ID in the API logs. Correct the grant or configuration so OCC can retry
  before the current token expires.
