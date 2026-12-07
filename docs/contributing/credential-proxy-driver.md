<a id="legacy-credential-egress-driver"></a>

# Develop a Credential Proxy Driver

Start with [who decides which requests may carry a credential](../design/credential-proxy-architecture.md).
The [Installation selects the Credential Proxy](../reference/drivers/selection.md#select-a-credential-proxy)
and a compatible Sandbox. TokenService owns the credential lifecycle. The Proxy
controls injection and the Sandbox enforces network policy. Compare the
[Driver contract](../reference/drivers/credential-proxy.md#interface) with
[current support](../reference/credential-sources.md#implementation-status).

Follow one binding through [admission](../flows/credential-source-lifecycle.md#2-bind-and-admit-an-agent-revision).
Inspect the [policy OCC saves](../../packages/contracts/src/deployment-policy.ts)
before changing a [Driver implementation](../../apps/controller/src/drivers/credential-proxy/README.md).
For a model request, check the [preset or Template](../../apps/controller/src/composition/model-credential-presets.ts)
and the [Harness settings](../reference/drivers/kubernetes-compute/model-provider.md).
If the saved rule is correct, check whether the runtime can express it and what
the launcher actually installs. A launcher that verifies the installed route
against the saved rule can detect a mismatch. Comparing both to a built-in
default would also reject an approved override.

The [Credential Design 1.0 RFC](../../specs/rfcs/20261124-credential-design-1-0/index.md)
records the design. Check amendments for the selected Driver, including
[proposed Strands changes](../design/credential-proxy-architecture.md#which-limits-belong-to-the-runtime).
Follow the [Driver RFC requirements](../../AGENTS.md#submit-an-rfc-before-changing-a-driver-contract)
before changing the contract.

<a id="1-choose-the-enforcement-boundary"></a>
<a id="2-return-one-registration"></a>
<a id="3-implement-preparation-and-release"></a>
<a id="4-bind-the-selected-transport"></a>
<a id="5-exercise-the-normal-agent-path"></a>
<a id="6-qualify-the-backend"></a>

Exercise [the Agent deployment lifecycle](../reference/drivers/credential-proxy.md#lifecycle)
through the selected Sandbox. Check that the Proxy refuses a mismatched target
before resolving a credential, reports readiness for the expected bindings and
removes access on the specified target. Compare an approved substitution with
a network-only request that must receive no credential. For rotating Sources,
check what the next request uses after renewal and after delivery fails. Follow the
[Driver verification guide](driver-development.md#3-verify-and-document-the-change).

The `LegacyEgressProxyDriver` and its protected exchanges were removed. The
[former implementation walkthrough](https://github.com/openclaw/openclaw-enterprise/blob/691409b2130052b4403d396dd91c7f20b468cd47/docs/contributing/credential-proxy-driver.md)
applies to that earlier source revision.
