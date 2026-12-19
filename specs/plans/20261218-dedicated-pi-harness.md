# Deliver the Dedicated Pi Harness

- **Owner:** rrbanda
- **Scope:** [RFC-20261218-dedicated-pi-harness](https://github.com/openclaw/openclaw-enterprise/pull/8928) (open). Add `rfc` frontmatter when that RFC merges.
- **Status:** [#8937](https://github.com/openclaw/openclaw-enterprise/pull/8937) implements Dedicated Pi on Kubernetes Compute. The current behavior is in the [Dedicated Pi reference](../../docs/reference/dedicated-pi-harness.md).

## Decisions for the RFC's open questions

1. **Listener protocol:** The gateway keeps the session and uses the acpx plugin's
   `pi` agent. acpx starts only a local stdio process, so its `agents.pi.command`
   runs an OCE relay. The relay carries ACP unchanged over a WebSocket to a Pi
   listener in the Harness Pod. The listener starts `pi-acp` for each connection.
   `pi-acp` remains, because Pi has no ACP or network mode.
2. **Wire check:** The relay sends the per-Agent capability token that Dedicated
   Codex uses, as `Authorization: Bearer`. The listener compares the token's SHA-256
   in constant time and refuses a missing or wrong token with `401`. The existing
   per-Agent NetworkPolicies admit only this Agent's gateway.
3. **Pi settings:** The listener writes `models.json` with provider `compatible`,
   the Installation `baseUrl`, the `api` protocol, `apiKey` `$OPENAI_API_KEY` and the
   admitted model IDs. `settings.json` sets the default model, `sessionDir` and
   `defaultProjectTrust` `never`.
4. **Image:** The runtime image's `pi-harness` stage installs Pi 1.10.0, `pi-acp`
   0.0.36, acpx 2026.12.8 and ws 8.23.0 from a frozen lockfile without lifecycle
   scripts. Only Dedicated Pi gateways load acpx, through `plugins.load.paths`,
   because acpx enables itself by default.

## Delivery

1. Admission: `agentRuntime.id` `pi`, the `pi-acp` program, `pi@1.0.0`, refusal of
   embedded mode and Sandbox Drivers, direct static-key delivery, and migration
   `0161_dedicated_pi_startup`.
2. Kubernetes Compute: the Dedicated Codex workload shape with the Pi program, the
   workspace node, retained `pi-sessions`, and the acpx gateway entry.
3. Packaging: `deploy/runtime/pi-harness` and the Dockerfile stage.
4. Verification: the Dedicated Pi case in `harness-topology-k3d-real.test.mjs` and
   Compute admission conformance.

## Verification record

On 2026-12-18, a local k3d cluster on Podman ran a controller built from this branch
and the deployed runtime image plus the `pi-harness` layer:

- A Dedicated Pi Agent deployed through the API. A chat turn ran Pi's `bash` tool in
  the Harness Pod and wrote a file in `/home/node/workspace`.
- A later turn continued the conversation. After the Harness Pod was replaced, Pi
  resumed the session once the workspace node reconnected.
- The gateway Pod had no `OPENAI_API_KEY`. The listener returned `401` for a missing
  or wrong token. Another Agent's gateway could not connect to the listener.
- `tini` ran as PID 1 and the Pod had no zombie processes.
- A Configuration with `tools.deny` failed each turn with `AgentHarnessPreflightError`.

## Remaining gaps

- The full runtime image was not rebuilt from source. The local proof added the
  `pi-harness` layer to the existing runtime image. Run the image verification
  workflow before merge.
- The harness topology suite was not run end to end on a fresh cluster.
- Console support is a RFC non-goal and is not in this change.
- acpx 2026.12.8 differs from the pinned OpenClaw source version (2026.12.14) until
  that release passes the release-age wait.
