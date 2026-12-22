# Settings reference

For `OCC_METRICS_ENABLED`, `OCC_METRICS_HOST`, `OCC_METRICS_PORT`, and their
private-listener boundary, see [OCC metrics](metrics.md).

Use this reference to configure the OpenClaw Enterprise controller and worker,
local Compose stack, PostgreSQL and its migrations, and Drivers. Development
uses local admission. The Docker Compute preview profile uses PostgreSQL and the
bundled Docker Compute and filesystem
Configuration Drivers; choose the Kubernetes profile in [Local Setup](../guides/quickstart.md)
to deploy an Agent.
Production reads Installation settings and selected Driver options from
trusted startup YAML and requires durable state, the singleton Installation,
and user session authentication. Both development and production
support reviewed bundled and installed IAM, Compute, Sandbox, and Configuration
Drivers.
PostgreSQL-backed Installations may additionally select the bundled ChatGPT
Service Account Driver.

For packaged Kubernetes deployment, immutable image inputs, operator-provisioned
Secrets, dedicated migration credentials, and exact network selectors, see
[Production Kubernetes deployment](../guides/deploy.md).

For the bundled Agent runtime image and its build recipe, see
[`deploy/runtime`](../../deploy/runtime/README.md).

The controller reads environment variables directly from its process. It does
not automatically load `.env` or [`.env.example`](../../.env.example). Export values
in your shell, pass them inline, or explicitly use Node's `--env-file` option.
The checked-in example documents local Compose and PostgreSQL variables, but the
controller still reads only values passed into its process.

If an ignored local `.env` file contains the complete required configuration,
load it explicitly:

```bash
node --env-file=.env apps/controller/src/server.mjs
```

`OCC_CONFIG_PATH` separately selects the trusted Installation startup YAML. The
path must be absolute and is required in production; development can omit it
to use its existing local defaults. Both processes read the same closed-schema
document containing `occ` and the required Configuration, IAM, and Compute
Driver selections. Include `drivers.secret` unless you select OpenShell TokenService.
Development without this YAML selects no Secret Driver. PostgreSQL-backed Installations
can also configure the optional
[ChatGPT Backend and its ServiceAccount Driver](backends.md#installation-configuration);
only the API reads its admin Secret. See
[Installation startup configuration](configuration.md#installation-startup-configuration)
for the complete document shape. OCC resolves its singleton Installation internally.

The optional `logging` block in the same startup YAML controls the shared OCC
operational logging level:

```yaml
logging:
  level: info
```

`level` accepts `debug`, `info`, `warn`, or `error` and defaults to `info` when
omitted. The block is closed: unknown logging keys or invalid levels fail
startup. API, worker, migration, and bootstrap processes read it at startup. A
later authorized Agent deployment freezes the same level into the admitted
AgentRevision used by gateway and Codex runtimes. This setting is not persisted
as an Installation resource and does not configure OTLP export. Remote export is
configured only in operator-owned OpenTelemetry Collector files mounted by
Compose or Helm. Use the [observability guide](../guides/observability.md)
for setup and verification; the [common logging flow](../flows/common-logging.md)
traces the lifecycle.

OCC TokenService stores Source and Client credentials through the
[Kubernetes Secret Driver](drivers/kubernetes-secret.md#tokenservice-private-custody).
[OpenShell TokenService](credential-sources/openshell.md) uses its own Providers
and Workspace Secrets. Neither choice changes the operator-provided Secrets
for database access or the ChatGPT Backend.

The optional `drivers.sandbox` selection requires bundled Kubernetes Compute.
The bundled [OpenShell Sandbox Driver](drivers/openshell-sandbox.md) also
requires a matching [OpenShell Backend](backends.md#openshell-gateway) and
dedicated Codex or supported dedicated OpenClaw. Select TokenService and the
paired native Credential Proxy for managed Source delivery.
[Driver selections](drivers/selection.md#supported-selections)

For contributor test variables, fixtures, and commands, see the
[testing guides](../testing/README.md).

Choose [development mode](agents/deployment.md#development-mode) separately
for each Agent deployment. The controller process environment cannot opt in.

## Agent system prompt

By default, each new deployment tells the Agent which managed GitHub
repositories it can use, even without a local checkout. The Gateway adds
the following template's result to the Harness instructions. It leaves
workspace files such as `AGENTS.md` unchanged.

```text
{{#if repository_access}}
You have access to these repositories.
{{repository_access}}
{{/if}}
```

The model provider and anyone who chats with the Agent
may learn the repository names and permissions. Keep secrets out of the
template. Review who can use the Agent before deployment.

### Repository access

`{{repository_access}}` expands to one line per managed repository, sorted by
`owner/repo`. Each line shows Git read-only or read/write and the permitted
[GitHub operations](repository-credentials/access-levels.md). For example,
creating a pull request and requesting a merge are separate permissions.
GitHub can still deny the request.

Only grants approved for this deployment on Dedicated Codex or Dedicated
OpenClaw supply the list. Public reads, separate broker sessions and other
repositories available to the Namespace do not appear. With no matching
grants the variable is empty, so the default adds nothing.

### Change the template

Both API operations require `administer` on the Installation. A custom
template replaces the built-in template across all Namespaces. Running
Agents keep their instructions until you redeploy them.

1. [GET /installation/agent-system-prompt](api.md#get-installationagentsystemprompt)
   returns one field in `data`. The `template` string contains the current
   override or the built-in template shown above.
2. [PUT /installation/agent-system-prompt](api.md#put-installationagentsystemprompt)
   accepts only `template`. Send the entire replacement in one request.
   This example adds a general instruction and limits the Git instruction to
   Agents with managed repository access.

   ```json
   {
     "template": "Summarize your findings.\n{{#if repository_access}}\nAsk before pushing.\n{{repository_access}}\n{{/if}}"
   }
   ```

3. Check `data.template` in the response. The last successful write wins.
   If you lose the response, use GET before retrying to avoid overwriting
   another administrator's changes.
4. [Deploy the Agent](agents/deployment.md#versions-and-deployment) and start
   a new chat. Ask which repositories it can use. To check actual access,
   verify an allowed Git operation against a known repository.

Use plain text, `{{repository_access}}` and Handlebars
`{{#if repository_access}}…{{else}}…{{/if}}`. The `else` branch is optional.
OCC checks both branches. Other variables, helpers, partials and
subexpressions are invalid. PUT rejects invalid syntax, NUL, nonempty
whitespace-only strings and input over 8 KiB in UTF-8. Deployment fails
if rendering fails or the result exceeds 16 KiB in UTF-8.

Send `{"template": ""}` to disable the addition or `{"template": null}` to
restore the default. A reset returns the built-in template text. A plain
text template without the variable omits the list.

OCC stores the override, the last editor and the update time in PostgreSQL.
The audit event records who made the change and when. It omits the template
text.

### Delivery limits

A nonempty result requires [Compute support](drivers/compute.md#property-supports-system-prompt).
Kubernetes uses the `oce-system-prompt` Gateway plugin for embedded OpenClaw,
Dedicated OpenClaw and Dedicated Codex. Docker and SSH reject nonempty
results. If deployment fails, check the Gateway image and plugin settings.
The plugin requires conversation access and permission to modify the prompt.
It ignores conversation content. A blank result needs no plugin.

For a nonempty addition, remove custom `plugins.load.paths` from the Gateway
configuration. Only the following image paths can appear in this list.
OCE adds the prompt plugin itself.

- `/app/oce-plugins/oce-system-prompt`
- `/app/oce-plugins/oce-runtime-audit`
- `/usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy`

Deployment fails if the configuration disables the plugin or its required
permissions, installs another copy or defines a conflicting plugin ID.

A resumed chat can retain old instructions after a deployment. A hook error
or the model's context limit can omit or shorten the addition. OCE does not
check each model request or block a turn on delivery. The prompt grants
no access. Repository policy and credential checks still apply after access
changes, even when an earlier prompt lists the repository.

## Deployment and startup

[Local Setup](../guides/quickstart.md) covers the Kubernetes development profile
and its initial control-plane checks. The [deployment guide](../guides/deploy.md)
covers production preparation, Helm installation, Agent verification, and
recovery. The references below define supported settings, including their
defaults, precedence, and security requirements.

## Configuration owners

- [Development controller settings](settings/development.md) owns development inputs, optional controller environment, and fixed development security settings.
- [Production controller settings](settings/production.md) owns production API inputs, Installation bootstrap input files, and Helm log collection.
- [OIDC controller settings](settings/oidc.md) owns generic provider configuration, API egress and private CA trust.
- [Worker, Compose, and PostgreSQL settings](settings/operations.md) owns worker environment, local services, storage, and migration tooling.
- [Programmatic settings](settings/programmatic.md) owns TypeScript constructor options for controller composition, Drivers, and the durable queue.

The startup YAML and logging-level contract above applies across these pages.
Each field table remains defined by its linked owner.
