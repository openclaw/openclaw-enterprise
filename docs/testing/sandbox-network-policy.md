# Verify sandbox egress on a disposable installation

Use an approved test credential only for the HTTPS model request. Never send
credentials to the HTTP listeners.
Review the [Credential Proxy limits](../reference/drivers/credential-proxy.md#limits)
before running either case.

Run [`sandbox-network-policy`](../../tests/helpers/qa-sandbox-network-policy.ts)
once for OpenShell and once for managed stock Strands Box. This manual QA
scenario uses two real model turns per Driver. Hosted jobs do not select it.

## Prepare the installation

1. Prepare [disposable Kubernetes](kubernetes.md#kubernetes-model-turns-and-secrets)
   with enforced NetworkPolicies and PostgreSQL. Use a ready Namespace, a
   dedicated Codex Configuration with HTTP chat and shell access, and a managed
   OpenAI Responses Source. Start with `networkPolicies: []`.
2. On the runner, choose an isolated private IPv4 address outside protected
   infrastructure and two free adjacent TCP ports. Map `exact.qa.test`,
   `one.private.qa.test` and `deep.one.private.qa.test` to this address in
   the Worker and Sandbox resolvers. Use only test-owned destinations.
3. In the [Installation ceiling](../reference/settings/installation-network-policy-ceiling.md),
   allow `/**` on the first port for those names, `*.private.qa.test` and the
   literal address. On the second port, allow `/**` for `exact.qa.test` and
   only `/usr/bin/curl` for `deep.one.private.qa.test`. Allow `/**` for
   `api.openai.com:443` to check that the binding restricts the saved rule.
4. Create a mode-`0600` JSON file with `apiOrigin` (numeric loopback HTTP origin
   with port), `serviceKeyFile` (absolute path), `namespaceId`, `configurationId`,
   `sourceId`, `address` and `port` (first port as an integer). The mode-`0600`
   service key file contains the key or CLI response. The caller needs authority
   to create, deploy, chat with, stop and delete the test Agent, read its
   Configuration and Source, use the Source and
   [enable and edit its policy](../reference/sandbox-policies.md#authority-and-admission).

## Run both cases

From the repository root, run the OpenShell case with the private input file.
Use a new [private attempt directory](ci/run-lanes.md#run-a-complete-local-attempt)
for each run.

```sh
OCC_TEST_QA_INSTALLATION=kubernetes OCC_TEST_QA_PRESET=Codex \
OCC_TEST_QA_SCENARIOS=sandbox-network-policy OCC_TEST_QA_SANDBOX_DRIVER=openshell \
OCC_TEST_SANDBOX_NETWORK_INPUT_FILE=/absolute/private/network.json \
  node scripts/ci/run-tests.ts run qa-matrix --lifecycle complete \
    --attempt "$HOME/oce-openshell-network-attempt-1"
```

Repeat with `OCC_TEST_QA_SANDBOX_DRIVER=strands-box`, its input file and
`--attempt "$HOME/oce-box-network-attempt-1"`.

## Verify the result and clean up

Require a passing stage for each Driver. The listener must receive only the
control requests after save. After Stop and redeployment, it must also receive
all four newly admitted requests without credentials. QA deletes its Agent and
closes both listeners. If deletion fails, retry through the original Worker
before removing the installation.
