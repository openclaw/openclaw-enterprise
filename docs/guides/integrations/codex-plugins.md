---
tags: [human_verified]
# Backfilled from the verification tag recorded in e22f558c0.
last_verified: "2026-11-02"
---

# Add Codex plugins to an OpenShell Agent

Enable Linear on the Codex Agent you created during setup (`fred` in this example), then ask it to list teams. You can [add Git](../repository-credentials/openshell-git-push.md) to the same Agent before or after Linear. For dedicated OpenClaw Agents using managed CLI or hosted MCP plugins, see [Get started with managed OpenClaw plugins](../topics/openclaw-plugins.md).

## Before you start

Use a Dedicated Codex Agent with a ready model Source from ChatGPT device
login (OAuth) or a Codex personal access token (PAT). Enable hosted Apps and
authorize Linear for that ChatGPT account. Check [hosted discovery connectivity](../deploy/installation-profiles.md#hosted-discovery-connectivity).
The Agent uses the [same ChatGPT account](../../reference/drivers/codex-plugin.md#hosted-plugin-requests)
to install Linear and call its tools.

Complete [Deploy your first Agent](../deploy/deploy-first-agent.md), including browser onboarding and reopening the same conversation. For an older Kubernetes or EKS walkthrough, [refresh the saved session](../deploy/quickstart-session.md#resume-a-kubernetes-or-eks-installation) before redeploying. Continue in its Bash shell or source the private `session.sh` printed at the end of the guide. Use the same Agent and ready TokenService account Source. Selecting a plugin does not authorize a new connection.

## 1. Enable Linear and redeploy

<AccordionGroup>
<Accordion title="Console">

<Snippet file="../../snippets/openshell-quickstart/linear-console-selections.md" />

Save the plugin selections, then continue below to stop and redeploy the Agent.

</Accordion>
<Accordion title="CLI">

<a id="discover-linear-in-the-account-catalog" class="anchor-alias"></a>
<a id="find-linear-in-the-recorded-catalog" class="anchor-alias"></a>

### Find Linear in the hosted catalog

Search with the Agent's bound Source. Both you and the Agent need
[`operate` on that Source](../../reference/drivers/plugin.md#iam).

Search all pages. Continue only if exactly one available plugin is named
`Linear`. If the search fails, stop before changing the Agent.

```bash
plugin=$(
  pages=$(mktemp "$RUN_DIR/linear-pages.XXXXXXXX") || exit 1
  body='{"q":"linear"}'
  while :; do
    request POST "$base/agents/$agent/plugins" --data "$body" > "$RUN_DIR/plugins" || exit 1
    jq -ce '.data | select(has("nextCursor") and (.plugins | type=="array")) |
      {nextCursor, ids:[.plugins[] | select(.name=="Linear" and .available!=false) | .id]}' \
      "$RUN_DIR/plugins" >> "$pages" || exit 1
    body=$(jq -cs '
      last.nextCursor as $next |
      if $next==null then empty
      elif ($next|type)!="string" or $next=="" or (map(.nextCursor) | unique | length)!=length
      then error("Invalid or repeated catalog cursor")
      else {q:"linear", cursor:$next} end' "$pages") || exit 1
    [[ -n $body ]] || break
  done
  jq -rs '[.[].ids[]] | select(length==1) | first | strings | select(length>0)' "$pages"
)
printf 'Linear plugin ID: %s\n' "${plugin:?Linear is unavailable in this catalog or has multiple matches}"
```

### Enable Linear on the existing Agent

Use the ID from step 1. Add Linear to the current plugin map, then deploy a new Agent revision. Update one Agent draft at a time.

```bash
# GET and PATCH $base/agents/$agent: retain existing plugins and credential sources.
request GET "$base/agents/$agent" |
  jq --arg plugin "$plugin" '.data | {configurationId,
    plugins:((.plugins // {}) + {($plugin):{enabled:true,
      toolDefaults:{enabled:true,approval:"write_actions",reviewer:"human"}}})}' |
  request PATCH "$base/agents/$agent" --data-binary @- > "$RUN_DIR/plugin-agent"
```

</Accordion>
</AccordionGroup>

Stop the Agent in the operator session. Wait for the worker to clear the active revision, then deploy the saved draft. This interrupts the running Agent.

```bash
request POST "$base/agents/$agent/stop" > "$RUN_DIR/plugin-stop"
for ((attempt=0; attempt<90; attempt++)); do
  if request GET "$base/agents/$agent" |
    jq -e '.data.desiredRuntimeState=="stopped" and .data.activeRevisionId==null' >/dev/null; then
    break
  fi
  sleep 2
done
if (( attempt < 90 )); then
  deploy_and_wait
else
  echo 'Stop is incomplete. Check the Agent before deploying.' >&2
  false
fi
```

Continue after `deploy_and_wait` confirms the new revision is active.

<a id="verify-a-linear-read-through-openclaw"></a>

## 2. Verify a Linear read through OpenClaw

In your operator shell, prepare a read-only prompt with a unique marker so you can find this turn in fred’s transcript.

```bash
linear_marker="linear-$(openssl rand -hex 8)"
printf '%s\n' "$linear_marker" | tee "$RUN_DIR/linear-marker"
: > "$RUN_DIR/linear-run-id"
printf 'Use the Linear plugin to list teams with limit 3. Make no changes. Return the tool name, team IDs and result, and include marker %s in your reply.\n' \
  "$linear_marker" > "$RUN_DIR/linear-prompt"
```

<AccordionGroup>
<Accordion title="Console">

<Snippet file="../../snippets/openshell-quickstart/console-open-agent.md" />

<Snippet file="../../snippets/openshell-quickstart/console-linear-result.md" />

</Accordion>
<Accordion title="CLI">

```bash
# chat.send over wss://<private-gateway-host>/namespaces/$namespace/agents/$agent.
turn "$RUN_DIR/linear-prompt" > "$RUN_DIR/linear-result"
jq -er .runId "$RUN_DIR/linear-result" > "$RUN_DIR/linear-run-id"

# Check chat.history for the actual successful tool call, then compare it with the reply.
if jq -e '.outcome.status=="ok" and
  any(.history.messages[]?; .role=="toolResult" and
      .toolName=="codex_apps.linear.list_teams" and .isError!=true)' "$RUN_DIR/linear-result" > /dev/null; then
  jq '.history.messages[]|select(.toolName=="codex_apps.linear.list_teams")|.content' "$RUN_DIR/linear-result"
  jq -r '.outcome.terminalReply.text' "$RUN_DIR/linear-result"
else
  printf 'Read the existing run using the native transcript procedure below. Do not resend the prompt.\n'
fi
```

</Accordion>
</AccordionGroup>

### Read the existing run's native transcript

If display history omits the direct tool result or uses a dispatch envelope, read this Agent's existing Gateway transcript. This requires operator Kubernetes read and exec access. Use the transcript reader saved during setup and the saved marker. The CLI saves its exact run ID; the Console leaves that file empty and the unique prompt marker identifies the run. After opening a new shell, resume `session.sh` before running this block.

```bash
linear_marker=$(cat "$RUN_DIR/linear-marker")
linear_run_id=$(cat "$RUN_DIR/linear-run-id")

read -r gateway_ns gateway_pod < <(
  kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" get pods -n "${TENANT_NAMESPACE:?Resume the operator session}" \
    -l "openclaw.dev/agent=$agent" -o json |
    jq -er '[.items[] | select(.metadata.deletionTimestamp==null and
      (.metadata.name|startswith("gateway-")) and
      any(.status.containerStatuses[]?;.name=="gateway" and .ready))] |
      select(length==1) | first | [.metadata.namespace,.metadata.name] | @tsv'
)
kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" -n "$gateway_ns" \
  exec -i "$gateway_pod" -c gateway -- node --input-type=module-typescript - \
  "$linear_marker" "$linear_run_id" \
  < "$RUN_DIR/inspect-linear-transcript.mts" \
  > "$RUN_DIR/linear-transcript.json"
cat "$RUN_DIR/linear-transcript.json"
```

The [transcript reader](../../snippets/openshell-quickstart/inspect-linear-transcript.mts) opens the database read-only, finds the marked prompt, and matches a direct `codex_apps.linear.list_teams` call or its `dispatch_action` envelope to a successful result by tool-call ID in the same run. It returns that result and the terminal reply. Compare the team count (Console) or IDs (CLI) in `results[].content` with `reply`. Keep this file private because it contains connected-account data. Code Mode calls are not decoded by this reader. Missing evidence is not success; check the selected Pod and marker without replaying the turn.

A successful turn includes `codex_apps.linear.list_teams` and a reply matching its result. If plugin installation fails, check the [plugin installation requirements](../../reference/drivers/openshell-sandbox/harness-providers.md#codex-plugin-installation). You can now [add Git](../repository-credentials/openshell-git-push.md) to this same Agent, or [delete the Agent](../deploy/quickstart-delete-agent.md) and clean up the selected Installation.
