# Verify Teams channel support

Automated cases prove packaging, configuration, routing and egress against real
components with local Microsoft stand-ins. Only the
[live tenant procedure](#live-tenant-procedure) proves Microsoft delivery. The
[implementation plan](../../specs/plans/0056-teams-channel-support.md#verification-record)
records the results of each run.

## Runtime startup

From the repository root, resolve the [source build arguments](../../deploy/runtime/README.md#resolve-openclaw-build-arguments)
in Bash, then build the runtime and run its Teams startup test:

```bash
docker build -f deploy/runtime/Dockerfile -t oce-runtime:teams "${openclaw_build_args[@]}" .
OCC_TEST_RUNTIME_IMAGE=oce-runtime:teams node --test \
  --test-name-pattern='bundled Teams' tests/integration/runtime-image-startup.test.ts
```

This case starts the real bundled plugin and Microsoft Teams SDK in a fresh,
network-disabled runtime container. Synthetic credentials prove dependency
closure, native callback registration, rejection of missing and forged bearer
tokens, and absence of the legacy webhook listener. They do not prove Microsoft
tenant access, proxy connectivity, model execution or replies.

## Attachment proxy

The runtime case `runtime image's guarded fetch uses the Teams channel proxy
only when Compute marks it active` runs `tests/fixtures/teams-attachment-download.ts`
in the image. The fixture calls the public native `fetchWithSsrFGuard` SDK
function over real TLS through a local CONNECT fixture. Run it with the image
above:

```sh
OCC_TEST_RUNTIME_IMAGE=oce-runtime:teams node --test \
  --test-name-pattern='Teams channel proxy' tests/integration/runtime-image-startup.test.ts
```

Without `OPENCLAW_PROXY_ACTIVE`, the guarded fetch fails and sends no CONNECT,
although `HTTPS_PROXY` is set. With the marker, it sends one CONNECT to
`graph.microsoft.com:443` through `HTTPS_PROXY`. The case proves only that
Compute's proxy variables select the proxy for native guarded fetches. It does
not prove redirects, storage hosts, media saving, the Teams downloader, a Teams
activity, Microsoft network access, file permission or a model turn.

## Console and directory

`tests/browser/console-agent-channels.test.ts` runs the regular Console workflow
through the development HTTP API, in Chromium:

- Save separate personal and channel access, bind a static Credential Source,
  and keep the native plugin selection.
- Save, reopen and clear the optional SharePoint upload site ID. This proves
  configuration handling, not Microsoft upload permissions or file delivery.
- Look up Team names through the real API, OCC, IAM, OCC TokenService and bundled
  Channel Driver against a local Microsoft protocol fixture. The case checks
  pointer selection that keeps focus in the search box, chips, the next result
  page, typed exact IDs, saving and reopening, and manual entry after consent
  denial.

`tests/integration/teams-directory.test.ts` also checks Team-scoped requests,
pagination, refusal of foreign continuations, a missing `teamId`, an unknown
Team, the `409` deploy refusal without the OCC listener, and response
sanitization. These
fixtures do not prove live Graph authentication or RSC consent. Storybook's
`Components/Channels/Teams*` stories are simulated UI evidence, not deployment
proof.

## Helm packaging and callback ownership

Run `node --test tests/integration/production-kubernetes-packaging.test.mjs`
with Helm and yq installed. It checks the opt-in TLS listener, explicit ingress
peers, the OCC listener destinations and refusal of conflicting settings in the
rendered chart, not live Envoy policy enforcement.

The retirement case in `tests/conformance/kubernetes-compute.test.mjs` runs
serving and candidate callback ownership, exact method, path and header rules,
cutover, and disable cleanup through the production Driver with a substituted
Kubernetes transport. Its manifest assertions do not prove that public requests
pass through Envoy.

[First Agent Smoke](ci/first-agent-smoke.md) sends an unsigned `POST` and a
`GET` to a serving Teams Agent's callback URL through the Envoy `channels`
listener, from the listener's admitted ingress peer. Envoy passes the `POST`
without the OCE API key and the Teams SDK returns `401`; the `GET` returns
`404`. This proves the route and its policy in a real cluster, not Microsoft
delivery.

## Managed egress on Helm

The [Kubernetes configuration lane](../../scripts/ci/test-suites/k3d-fixture-configuration.json)
runs the [pinned Envoy test](slack.md#slack) on merge and in Full Integration.
It uses the installed Slack and Teams Driver rules to check which requests
reach a loopback proxy from each listener. It checks Slack, Microsoft Graph,
the configured OneDrive host and an unlisted host. It does not deploy Agents.

To check isolation between Pods on a fresh Helm installation, prepare the
[Slack Live inputs](slack.md#slack), including an authorized `OPENAI_API_KEY`,
`OCC_TEST_OPENAI_MODEL` and `NODE_BASE_IMAGE`. Reserve the Slack app for this run.
In the private environment file, set `OCC_TEST_TEAMS_APP_ID` and
`OCC_TEST_TEAMS_TENANT_ID` to the GUIDs for a dedicated test bot and its tenant.
Set `OCC_TEST_TEAMS_APP_PASSWORD_FILE` to the path of a private regular file
that contains the bot password.

```sh
OCC_TEST_TEAMS_LIVE=1 node --env-file="$TEST_ENV_FILE" scripts/ci/run-tests.ts run slack \
  --file tests/integration/channel-egress-helm-real.test.ts \
  --lifecycle complete --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
```

Use a [new attempt directory](ci/run-lanes.md#run-a-complete-local-attempt). The flag or
any one of the three bot inputs makes all three mandatory. The test posts to
Slack and uses Microsoft OAuth. It checks TLS, refusal of another Agent's
listener, Harness denial and listener removal for Teams-only and combined
deployments. It does not send a Teams message or change a Teams endpoint.
Run the whole file. Check `run.json` for a passing
`Helm retires the listener after Teams-only and combined isolation checks`
subtest and `result.json` for successful cleanup. A Slack-only result does not
establish these checks.

## QA matrix scenario

The [QA matrix](ci/qa-advisory.md) runs the `teams` scenario on Kubernetes with
the Codex Preset. `tests/helpers/qa-teams.ts` deploys a draft with random app
and tenant IDs and a random password in a static Credential Source. It expects
Microsoft OAuth to refuse the request through Envoy. The test checks for
`400 CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED` on `/channels/msteams/appPassword`
because a missing ID returns the same code before OAuth. The Agent's
`activeRevisionId` and its Gateway Pod do not change. The scenario does not
send a Teams message.

## Live tenant procedure

Use a disposable Teams bot and tenant with the
[operator setup](../guides/integrations/teams.md). Do not substitute a fabricated
Microsoft request for successful delivery.

1. Send a permitted personal message. The bot replies.
2. Mention the bot in an allowed channel. The bot replies in the same thread.
3. Send a mention from a denied sender, and an allowed message without a
   mention. Neither gets a reply.
4. Send callbacks with tokens for another app and another tenant. Both return
   `401`.
5. Remove the password binding. Save and deployment are refused.
6. Through the public Envoy listener, send another method, a neighboring path,
   an administrative path and forged OCE identity headers. None is admitted.
7. Redeploy and repeat step 1. Stop or delete the Agent and confirm that the
   callback route and its SecurityPolicy are gone.
8. Confirm the password exists only in the Agent-owned Gateway, and direct
   provider egress stays denied.
9. In a Team with directory consent, look up channels and members. In a second
   Team without consent, both lookups report missing consent.
10. Send a supported Teams file. Its bytes reach the Agent through the approved
    storage and redirect hosts, and an unapproved host is refused. Check an
    inline image, a channel file with a `Sites.Selected` read grant on the Team's
    site, and a OneDrive file from a personal or group chat.
11. For outgoing documents, grant the app `write` on the disposable Team's
    SharePoint site and leave the site ID empty. Send a document into a
    permitted standard channel and check its bytes, destination folder and
    organization-scoped sharing. Save that site's ID, deploy and repeat. Without
    the grant, or with the ID of a site the app cannot write to, the bot reports
    the failed upload and text still works. A group-chat send without
    chat-member access fails instead of broadening sharing. A read-only
    destination check does not prove upload or sharing.

Run the callback steps through a public hostname with a trusted certificate on
the shared public Envoy listener. A tunnel in front of Envoy proves callback
delivery, not direct public ingress.
