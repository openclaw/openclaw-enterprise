# Connect Jira Cloud to a dedicated OpenClaw Agent

Use the managed Jira plugin to read and change work with the pinned `jira-cli` executable. This setup uses a Jira Cloud account email and API token. The Agent can use the CLI's issue, epic, sprint, board, project, and release commands when the account and Connection Template permit them. It can create, edit, transition, comment on, and delete issues. The plugin has no per-command approval step, so select an account and Template whose authority fits the Agent's work.

## Before you start

- Use a dedicated OpenClaw Agent on Kubernetes with the `occ-plugin` Plugin Driver, OpenShell Sandbox, and staged Credential Proxy delivery. The controller and runtime images must contain the same reviewed Jira package release.
- Choose one Jira Cloud site in the form `https://<site>.atlassian.net`, an account email, and an Atlassian account API token without scopes. Keep the token out of Agent Configuration, plugin files, shell history, and chat.
- Have Installation administration to create a Connection Template, Namespace Credential Source `create`, exact Source `operate`, and Agent `update` and `deploy`. The Agent service principal also needs Source `operate`; native IAM can grant it during an authorized save.

The Console cannot create or edit a Basic Connection Template or set the Jira site's Plugin policy in this release. Use the HTTP API for these steps. The Console can still show the saved Agent and Source.

## Create the Template and Source

Send `POST /connection-templates` with this body. Replace the example host and Namespace ID. Keep each destination on the selected site. This Template permits all HTTP methods and API roots used by the pinned `jira-cli` version. Remove method and path entries to narrow an account's access. The Template stores no token.

```json
{
  "namespaceId": "ns_...",
  "displayName": "Jira CLI operations",
  "mode": "static",
  "destinations": [
    {
      "method": "GET",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/2/**"
    },
    {
      "method": "GET",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/3/**"
    },
    {
      "method": "GET",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/agile/1.0/**"
    },
    {
      "method": "POST",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/2/**"
    },
    {
      "method": "POST",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/3/**"
    },
    {
      "method": "POST",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/agile/1.0/**"
    },
    {
      "method": "PUT",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/2/**"
    },
    {
      "method": "PUT",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/3/**"
    },
    {
      "method": "PUT",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/agile/1.0/**"
    },
    {
      "method": "DELETE",
      "host": "example.atlassian.net",
      "port": 443,
      "path": "/rest/api/2/**"
    }
  ]
}
```

Record the returned Template ID. Send `POST /namespaces/{namespaceId}/credential-sources` with the following body. Submit the token through an authenticated client that does not retain request bodies in logs or history. The API returns a Source ID and does not return the token.

```json
{
  "name": "Jira account",
  "type": "static",
  "connectionTemplateId": "ctp_...",
  "secret": "<unscoped Atlassian account API token>"
}
```

The Source must be ready before selection. Static Templates define the allowed destination methods and paths. The Jira Plugin slot declares Basic authorization, and the OpenShell Proxy profile must match it.

## Configure and deploy the Agent

Add these nonsecret values to the Agent Configuration's `env.vars`. Save the full Configuration document with the Configuration API. Replace the site and email with the account selected above.

```json
{
  "JIRA_SERVER": "https://example.atlassian.net",
  "JIRA_LOGIN": "reader@example.com",
  "JIRA_AUTH_TYPE": "basic",
  "JIRA_CONFIG_FILE": "/usr/local/lib/oce/plugins/jira/config.yml"
}
```

Do not set `JIRA_API_TOKEN` in the Configuration. OCE supplies its placeholder from the selected Source. A different `JIRA_SERVER` from the selected site causes admission to fail.

The bundled CLI config has no default project or site-specific issue types. Pass `-p PROJECT` for project-scoped commands. For noninteractive issue creation, also pass `-t TYPE` and `-s SUMMARY`; Jira checks whether that type and the supplied fields are valid for the project.

Read the Jira credential slot and its current `releaseSha256` from `GET /namespaces/{namespaceId}/agents/{agentId}/plugins/capabilities`. Then send `PATCH /namespaces/{namespaceId}/agents/{agentId}` with the current `configurationId` and a Plugin map that preserves any other selected plugins:

```json
{
  "configurationId": "cfg_...",
  "plugins": {
    "occ-plugin:jira@1.0.0": {
      "enabled": true,
      "driverPolicy": {
        "releaseSha256": "<current Jira slot digest>",
        "site": "https://example.atlassian.net",
        "credentials": { "account": "cs_..." }
      }
    }
  }
}
```

Stop an active Agent revision before replacing a managed credential deployment. Send `POST /namespaces/{namespaceId}/agents/{agentId}/deploy` and wait for the new revision to become ready. A saved selection or revision ID alone does not prove that the worker started.

## Check access and remove it

Ask the Agent to run `jira issue view ISSUE-KEY --raw` for a harmless issue it may read. A successful issue result proves the installed CLI and the selected account can reach that Jira site. For a project search, run `jira issue list -p PROJECT -q 'project = PROJECT' --raw`. To check write access, use a disposable issue and ask the Agent to run `jira issue comment add ISSUE-KEY 'Test comment' --no-input`; verify the comment in Jira. Do not use a shared issue for this check.

The Sandbox admits only the selected site, approved Template destinations, and reviewed CLI method and path combinations for the pinned executable. Its OCE request guard rejects plaintext HTTP before Basic credential substitution. Another host, an unapproved method, or a path outside the reviewed API roots must fail before it receives this Source's token. Jira still applies the account's permissions. To remove access from a running Agent, use the [Source withdrawal procedure](../../reference/credential-sources/withdrawal.md). To disable the plugin, stop the active revision, clear the Plugin selection, and deploy a new revision before deleting the Source.

If deployment fails, compare the selected site, Template destinations, Configuration values, Source state, and package release digest. If the CLI starts but a Jira operation fails, check the account's Jira permission and the Sandbox denial without printing headers or tokens. See [managed Plugin limits](../../reference/drivers/openclaw-plugin.md#limits).
