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

The runtime case `runtime image downloads native guarded Teams media through the
channel proxy` calls the public native `fetchWithSsrFGuard` and
`saveResponseMedia` SDK functions against `tests/fixtures/teams-attachment-download.ts`
over real TLS through a local CONNECT fixture. Run it with the image above:

```sh
OCC_TEST_RUNTIME_IMAGE=oce-runtime:teams node --test \
  --test-name-pattern='native guarded Teams media' tests/integration/runtime-image-startup.test.ts
```

The case checks failure without the managed-proxy marker, a Graph redirect to
approved storage, saved bytes, removal of the bearer token before storage access,
and refusal of an unapproved redirect. It proves native guarded-fetch and
media-storage integration with the proxy. It does not prove the private Teams
downloader caller, a Teams activity, Microsoft network access, file permission
or a model turn.

## Console and directory

`tests/browser/console-agent-channels.test.ts` runs the regular Console workflow
through the development HTTP API, in Chromium and WebKit:

- Save separate personal and channel access, bind a static Credential Source,
  and keep the native plugin selection.
- Save, reopen and clear the optional SharePoint upload site ID. This proves
  configuration handling, not Microsoft upload permissions or file delivery.
- Look up Team names through the real API, OCC, IAM, OCC TokenService and bundled
  Channel Driver against a local Microsoft protocol fixture. The case checks
  mouse and keyboard selection, chips and exact IDs, pagination, dismissal,
  saving and reopening, and manual entry after consent denial.

`tests/integration/teams-directory.test.ts` also checks Team-scoped requests,
pagination, refusal of foreign continuations and response sanitization. These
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

## Managed egress on Helm

`tests/integration/channel-egress-helm-real.test.ts` checks Teams-only,
Slack-only and combined provider egress through real Envoy. For the Teams cases,
supply `OCC_TEST_TEAMS_APP_ID`, `OCC_TEST_TEAMS_TENANT_ID` and
`OCC_TEST_TEAMS_APP_PASSWORD_FILE` as the [Slack Helm setup](slack.md) describes.
The case uses Microsoft OAuth during deployment. It does not change a Teams
endpoint or send a Teams message. The [managed egress suite](kubernetes.md)
covers denied addresses and listener isolation.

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
    inline image, a SharePoint file and a OneDrive file.
11. For outgoing documents, grant a disposable SharePoint site, save its ID and
    deploy. Send a document into a permitted channel and check its bytes,
    destination folder and organization-scoped sharing. A missing destination
    gives an actionable error while text still works. A group-chat send without
    chat-member access fails instead of broadening sharing. A read-only
    destination check does not prove upload or sharing.

Run the callback steps through a public hostname with a trusted certificate on
the Envoy `channels` listener. A tunnel in front of Envoy proves callback
delivery, not direct public ingress.
