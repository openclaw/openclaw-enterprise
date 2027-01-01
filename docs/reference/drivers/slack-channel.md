---
kind: reference/driver/impl
---

# Bundled Slack Channel Driver

**Contents**

- [Overview](#overview)
- [Lifecycle](#lifecycle)
- [Configuration](#configuration)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Overview

The bundled [`SlackChannelDriver`](../../../apps/controller/src/drivers/channel/slack.ts)
checks Slack credentials, supplies network destinations for the Gateway, and
lets Console users find people and channels by name. It implements the
[Channel Driver contract](channel.md) for provider `slack`. OpenClaw Control
Plane (OCC) uses the selected Credential Source in the same Namespace.
The operator owns the Slack app, its installation, and its tokens.

## Lifecycle

### Credential validation

Before provisioning or deployment, the Driver checks each enabled account.
It skips disabled accounts. In Socket Mode, it checks the `xapp-` prefix of
the app token locally. It does not open a socket or test the app token with
Slack. HTTP mode skips this app-token check. Even if deployment succeeds,
Kubernetes Compute publishes no [public callback](../gateway-routing.md#public-domains).
Use Socket Mode for inbound Slack messages through this setup.

The bot token must start with `xoxb-`. The Driver calls
[`auth.test`](https://docs.slack.dev/reference/methods/auth.test/) and requires a
bot ID. An explicit Enterprise Grid installation must return an enterprise ID.
Other installations must return a workspace ID. Each request has its own
eight-second timeout. Validation sends no message.

After a token change, a new lookup uses the current Source. Submit a new
deployment to repeat admission checks. Compute removes the Agent's network
grants when it no longer needs them. The Driver does not create, rotate, or
revoke Slack tokens.

### Directory lookup

Each lookup checks the bot token with `auth.test` and requires a workspace ID,
including on Enterprise Grid. Grant the bot the scopes for the directories
that users need to search.

| Directory        | Bot scope       | Search                                                                               | Resolve an exact ID                                                                  |
| ---------------- | --------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| People           | `users:read`    | [`users.list`](https://docs.slack.dev/reference/methods/users.list/)                 | [`users.info`](https://docs.slack.dev/reference/methods/users.info/)                 |
| Public channels  | `channels:read` | [`conversations.list`](https://docs.slack.dev/reference/methods/conversations.list/) | [`conversations.info`](https://docs.slack.dev/reference/methods/conversations.info/) |
| Private channels | `groups:read`   | Same channel search                                                                  | Same channel lookup                                                                  |

In the Console, check the workspace and select a result, or paste exact IDs and
press Enter. Hover over a selected name to see its ID. You can remove a
selection even if Slack no longer returns a name. The Console saves selected
IDs and discards unselected search text.

Choose **Specific people** or **Everyone in these channels** explicitly.
Removing the last person leaves the access mode unchanged.

## Configuration

### Installation selection

OCC installs Slack by default. To select it explicitly, set the following
[Installation fields](channel.md#installation-selection) and restart.

| Setting                           | Type   | Requirement | Value, default, and constraints                                    |
| --------------------------------- | ------ | ----------- | ------------------------------------------------------------------ |
| `drivers.channel[].id`            | String | Required    | Use `slack-channel`. Its implementation ID is `occ/slack-channel`. |
| `drivers.channel[].configuration` | Object | Required    | Use `{}`. The Driver accepts no Installation options.              |

```yaml
drivers:
  channel:
    - id: slack-channel
      configuration: {}
```

### Enable lookup in production

Configure [managed channel egress](kubernetes-compute/channel-egress.md).
OCC derives its reserved listener from Installation settings and accepts only
the exact managed Service host. Directory callers cannot select an Agent
listener. The Gateway uses a separate route. Provider TLS stays end to end,
with certificate verification. Envoy receives no Slack credentials.

For Agent traffic, `enableRouting()` declares TCP port 443 for each of
`slack.com`, `slack-edge.com`, `slack-msgs.com` and `slack-files.com` and their
subdomains. File downloads use `files.slack.com` and can redirect to
`slack-edge.com` or `slack-files.com` hosts.
Compute checks addresses and enforces the grants for each Agent.

### Agent accounts

Set these fields under `channels.slack` in the native Gateway Configuration.
Bind each token name through `secretBindings` to a ready static OCC Credential
Source for the Dedicated Kubernetes Gateway. Use an environment SecretRef or
one complete `${NAME}` reference. See the
[account and binding examples](../configuration/secrets.md#native-channel-configuration)
for the other Gateway fields.

| Setting    | Type                 | Requirement | Value, default, and constraints                                                                                        |
| ---------- | -------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `botToken` | Credential reference | Required    | Bot token for each enabled account. No default token.                                                                  |
| `appToken` | Credential reference | Optional    | Required in Socket Mode. HTTP mode omits the app-token check.                                                          |
| `mode`     | String               | Optional    | Use `socket` or omit for Kubernetes. Both require app and bot tokens.                                                  |
| `enabled`  | Boolean              | Optional    | Set to `false` to skip this channel or account. Otherwise the Driver checks configured accounts.                       |
| `accounts` | Object               | Optional    | Named accounts inherit channel fields and can override them. Omit to use the channel settings for the default account. |

If named accounts omit `default` and the channel supplies the tokens for its
mode, the Driver also checks the implicit default account.

## Limits

- Omit lookup `context` or send `{}`. OCC rejects any key with
  `400 INVALID_REQUEST` before it reads the token.
- Slack limits results to what the bot can see. Channel searches exclude
  archived channels. A lookup reads one Slack page without a query or up to
  three with a query. It requests up to 100 matches in total. An empty, null,
  or absent [Slack cursor](https://docs.slack.dev/apis/web-api/pagination/)
  ends the search. Exact-ID reads run in batches of five.
- If Slack rejects your cursor with `invalid_cursor` on the first list call,
  OCC returns `400 INVALID_REQUEST` with `INVALID_VALUE` at `/cursor`. Restart
  without the cursor. If Slack rejects a `next_cursor` that the Driver follows
  within the same lookup, OCC returns `503 CHANNEL_DIRECTORY_UNAVAILABLE`,
  even if Slack repeated your cursor value.
- The Console waits 300 ms after typing. Each display page shows up to five
  matches. **Next page** and **Previous page** reuse fetched matches before
  the Console requests another Slack page. If that request fails temporarily,
  **Next page** retries it. Enter selects the active option or adds exact IDs
  first. Otherwise, Enter retries while that error is visible or starts a new
  search immediately.
- A user or channel whose Slack name contains control characters or is longer
  than 200 characters is shown with its ID as its name.
- Entering an exact ID can help when browsing fails. The
  [credential checks](channel.md#credential-checks) and [shared limits](channel.md#limits) still apply.

## Troubleshooting

OCC reports credential failures as `CHANNEL_CREDENTIAL_*` with the native field
path. The Driver releases unused HTTP error bodies. Errors omit token values
and raw Slack responses.

| Symptom                                                                | Check                                                                        | Recovery and expected result                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Validation reports a configuration conflict before contacting Slack.   | Check the reserved OCC listener.                                             | [Enable managed egress](#enable-lookup-in-production) and retry. OCC can contact Slack. Production has no direct fallback. |
| Validation rejects a credential.                                       | Check the field path, Source binding, token role, and installation identity. | Correct the reference or replace the token and submit again. The bot passes `auth.test` for the intended installation.     |
| Lookup fails after validation succeeds.                                | Check the workspace ID and required bot scopes.                              | Select a workspace bot or update its grants and reinstall the app as needed. Repeat lookup to see accessible matches.      |
| Slack limits requests, returns an invalid response, or is unavailable. | Check the configured route and Slack service status.                         | Wait for the rate limit or outage to clear, then retry. A successful lookup returns the workspace and a page of results.   |
