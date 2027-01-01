import {
  assertChatStreamStopAndResume,
  assertStockChatReconnected,
  submitChatTurnWithAssistantProof,
  textFromFrame,
  waitForStockUi,
} from "../helpers/native-ui-chat.ts";
import assert from "node:assert/strict";
import {
  keycloakBrowserRoute,
  keycloakHostPort,
  keycloakRealmAdmin,
  keycloakRealmRows,
} from "./ci-keycloak-realm.ts";
import { tlsPeerCertificate } from "./tls-peer-certificate.ts";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { chromium } from "playwright";

import { runControllerProbe } from "./envoy-workspace-gateway.mjs";
import { createKubernetesClient, explicitK3dSelection } from "./kubernetes-real.ts";

import { nativeAdminTarget } from "../../apps/controller/src/gateway/native-admin.ts";
import {
  arrangeProductionTopology,
  assertActualModelTurn,
  assertTenantApiRouteAccess,
  kubectl,
  resource,
  resources,
  waitFor,
  waitForReadyGatewayPod,
} from "../helpers/harness-topology-k3d-real.mjs";

import { createNativeIngressTransport } from "./native-admin-ingress-transport.ts";
import {
  checkLostCompletion,
  checkRefusedRestores,
  checkRestoreRecovery,
  deleteRestoredAgent,
  restoreBeforeGateway,
} from "./gateway-restore.mjs";

// Keep review media separate from the private ingress key and certificate.
async function nativeMediaDirectory(scenario) {
  const root = process.env.OPENCLAW_CI_NATIVE_BROWSER_EVIDENCE_DIR ?? tmpdir();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, scenario + "-"));
}

async function recordNativeChatTurn(
  page,
  marker,
  frames,
  media,
  clip,
  { existing, record = Boolean(process.env.OPENCLAW_CI_NATIVE_BROWSER_EVIDENCE_DIR) } = {},
) {
  if (!record) {
    return submitChatTurnWithAssistantProof(page, marker, frames, waitFor, undefined, existing);
  }
  let recording;
  let replyFrames = 0;
  let replyVisible = false;
  const onFrame = () => {
    if (replyVisible) {
      replyFrames += 1;
    }
  };
  let stopping;
  let timer;
  const stop = () => (stopping ??= recording?.dispose());
  const finishRecording = () => {
    clearTimeout(timer);
    return stop();
  };
  let result;
  try {
    result = await submitChatTurnWithAssistantProof(
      page,
      marker,
      frames,
      waitFor,
      async () => {
        // The helper has navigated away from settings. Start only on the synthetic
        // chat composer, after authentication; never record login or raw config.
        await waitForStockUi(page);
        await page.locator(".agent-chat__composer-combobox > textarea").first().waitFor();
        recording = await page.screencast.start({
          path: join(media, clip + ".webm"),
          size: page.viewportSize(),
          ...(existing ? { onFrame } : {}),
        });
        // Bound review footage without shortening the real model-turn deadline.
        timer = setTimeout(() => {
          void stop().catch(() => {
            // finishRecording awaits the same promise when the turn settles.
          });
        }, 60_000);
      },
      existing,
    );
    if (existing) {
      // A terminal WebSocket event alone does not mean the browser painted it.
      const reply = page.getByRole("log").getByText(marker, { exact: true });
      await reply.waitFor({ state: "visible", timeout: 60000 });
      await reply.scrollIntoViewIfNeeded();
      const inView = () =>
        reply.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return (
            box.width > 0 &&
            box.height > 0 &&
            box.top >= 0 &&
            box.left >= 0 &&
            box.bottom <= globalThis.innerHeight &&
            box.right <= globalThis.innerWidth
          );
        });
      assert.ok(await inView(), "restored reply outside recording viewport");
      replyVisible = true;
      // Give the compositor time to deliver a legible final frame. A clip that
      // reached the cap, or a static page with no fresh frame, needs a new take.
      await page.waitForTimeout(1200);
      clearTimeout(timer);
      if (stopping || !replyFrames) {
        await finishRecording();
        stopping = undefined;
        replyFrames = 0;
        const path = join(media, clip + "-reply.webm");
        recording = await page.screencast.start({ path, size: page.viewportSize(), onFrame });
        await waitFor("completed exchange screencast frame", () => replyFrames > 0, 10000);
        await page.waitForTimeout(1500);
        await finishRecording();
        assert.ok((await stat(path)).size > 0, "missing completed exchange recording");
      }
      assert.ok(
        replyFrames > 0 && (await reply.isVisible()) && (await inView()),
        "no captured frame of the rendered reply",
      );
    }
  } catch (error) {
    try {
      await finishRecording();
    } catch {
      // Preserve the chat failure if stopping the recording also fails.
    }
    throw error;
  }
  await finishRecording();
  return result;
}

function hostSuffixPattern(domain) {
  return new RegExp(`\\.${domain.replaceAll(".", "\\.")}$`);
}

function expectedNativeAdminTarget(topology, publicOrigin, domain) {
  assert.ok(topology.installation?.id, "native admin target derivation requires Installation id");
  return nativeAdminTarget({
    publicOrigin,
    installationId: topology.installation.id,
    agent: topology.agent,
    revision: topology.revision,
    domain,
  });
}

async function createNativeIngress(context, { artifacts, nativeDomain }) {
  const publicHost = `oce-native.${nativeDomain}`;
  const { server, sockets, certificateSpki, setUpstream } = await createNativeIngressTransport({
    artifacts,
    nativeDomain,
    publicHost,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  context.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  assert.equal(typeof address, "object");
  assert.notEqual(address, null);
  return {
    origin: `https://${publicHost}:${address.port}`,
    browserArgs: [
      `--host-resolver-rules=MAP ${publicHost} 127.0.0.1,MAP *.${nativeDomain} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${certificateSpki}`,
    ],
    setUpstream,
  };
}

async function launchBrowser(context, ingress) {
  const browserExecutable =
    process.env.OCC_TEST_BROWSER_EXECUTABLE === undefined ||
    process.env.OCC_TEST_BROWSER_EXECUTABLE.length === 0
      ? undefined
      : process.env.OCC_TEST_BROWSER_EXECUTABLE;
  const browser = await chromium.launch({
    ...(browserExecutable === undefined ? {} : { executablePath: browserExecutable }),
    args: ingress.browserArgs,
    headless: true,
  });
  context.after(() => browser.close());
  return browser;
}

async function login(page, credentials) {
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/console\//);
}

function agentDetailPath(topology) {
  const path = new URL(`/console/agents/${topology.agent.id}`, "https://example.invalid");
  path.searchParams.set("namespace", topology.agent.namespaceId);
  path.searchParams.set("revision", topology.revision.id);
  path.searchParams.set("tab", "workspace");
  return `${path.pathname}${path.search}`;
}

async function nativeAdminStatus(topology) {
  const status = await topology.adminRequest(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/native-admin`,
  );
  assert.equal(status.status, 200, JSON.stringify(status.error));
  return status.data;
}

async function readOceControlState(topology) {
  const [agent, configuration] = await Promise.all([
    topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    ),
    topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`,
    ),
  ]);
  assert.equal(agent.status, 200, JSON.stringify(agent.error));
  assert.equal(configuration.status, 200, JSON.stringify(configuration.error));
  return {
    activeRevisionId: agent.data.activeRevisionId,
    revisionId: topology.revision.id,
    configuration: configuration.data,
  };
}

async function redeployWithNativeAdminAccess(topology, publicOrigin, nativeDomain) {
  const targetForStableOrigin = expectedNativeAdminTarget(topology, publicOrigin, nativeDomain);
  const current = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`,
  );
  assert.equal(current.status, 200, JSON.stringify(current.error));
  const values = structuredClone(current.data.values);
  values.gateway = {
    ...values.gateway,
    controlUi: {
      ...(values.gateway?.controlUi ?? {}),
      enabled: true,
      allowedOrigins: [targetForStableOrigin.origin],
    },
    auth: {
      ...(values.gateway?.auth ?? {}),
      trustedProxy: {
        ...(values.gateway?.auth?.trustedProxy ?? {}),
        requiredHeaders: [
          ...new Set([
            ...(values.gateway?.auth?.trustedProxy?.requiredHeaders ?? []),
            "x-openclaw-scopes",
          ]),
        ],
        // Identity grants supply administration; device enrollment need not grant it.
        deviceAutoApprove: { enabled: true, scopes: ["operator.read", "operator.write"] },
      },
    },
  };
  const patched = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`,
    {
      values,
      ...(current.data.secretBindings === undefined
        ? {}
        : { secretBindings: current.data.secretBindings }),
    },
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.error));
  const previousGatewayUid = topology.gatewayPod.metadata.uid;
  const deployed = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/deploy`,
    { development: true },
  );
  assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  await waitFor(`native-admin revision ${deployed.data.id} activation`, async () => {
    const observed = await topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    );
    assert.equal(observed.status, 200);
    return observed.data.activeRevisionId === deployed.data.id ? observed.data : undefined;
  });
  try {
    await waitFor(`worker completion of native-admin revision ${deployed.data.id}`, () =>
      topology.events.find(
        (event) =>
          event.event === "worker.completed" &&
          event.revisionId === deployed.data.id &&
          event.outcome === "success",
      ),
    );
  } catch (cause) {
    const events = topology.events
      .filter((event) => event.revisionId === deployed.data.id)
      .slice(-8)
      .map(({ event, code, outcome, revisionId }) => ({ event, code, outcome, revisionId }));
    throw new Error(`Native admin revision did not finish: ${JSON.stringify(events)}`, { cause });
  }
  topology.revision = deployed.data;
  topology.gatewayPod = await waitForReadyGatewayPod(
    topology,
    topology.revision.id,
    previousGatewayUid,
  );
  return expectedNativeAdminTarget(topology, publicOrigin, nativeDomain);
}

async function assertNoNativeCredentialLeak(page, protectedValues) {
  const html = await page.locator("body").innerText({ timeout: 30_000 });
  for (const value of protectedValues.filter(Boolean)) {
    assert.equal(html.includes(value), false, "native browser output must not expose credentials");
  }
}

async function assertServiceWorkerRegistrationBlockedByCsp(page) {
  const result = await page.evaluate(async () => {
    try {
      await globalThis.navigator.serviceWorker.register("/native-admin-proof-worker.js");
      return {
        ok: true,
        registrations: (await globalThis.navigator.serviceWorker.getRegistrations()).map(
          (registration) => registration.scope,
        ),
      };
    } catch (error) {
      return {
        ok: false,
        name: error?.name,
        message: error?.message,
        registrations: (await globalThis.navigator.serviceWorker.getRegistrations()).map(
          (registration) => registration.scope,
        ),
      };
    }
  });
  assert.equal(
    result.ok,
    false,
    `native admin service worker registration must reject: ${JSON.stringify(result)}`,
  );
  assert.equal(result.name, "SecurityError", JSON.stringify(result));
  assert.match(result.message ?? "", /Content Security Policy|worker-src|policy/i);
  assert.deepEqual(result.registrations, [], "native admin must not install a ServiceWorker");
}

async function openNativeAdminConsole(page, nativeOrigin, mode = "admin") {
  const link = page.getByRole("link", {
    name: mode === "chat" ? "Open chat" : "Open Agent UI",
    exact: true,
  });
  const root = new URL("/", nativeOrigin).href;
  assert.equal(await link.getAttribute("href"), root);
  const [nativePage] = await Promise.all([page.waitForEvent("popup"), link.click()]);
  await waitForStockUi(nativePage);
  // Navigation Timing keeps the loaded document URL when the stock UI replaces "/" with chat.
  const documentUrl = await nativePage.evaluate(
    () => performance.getEntriesByType("navigation")[0]?.name,
  );
  assert.equal(documentUrl, root, "Open Agent UI must load the native root document");
  assert.equal(new URL(nativePage.url()).origin, nativeOrigin);
  assert.equal(await nativePage.evaluate(() => globalThis.window.opener === null), true);
  return nativePage;
}

async function openRawEditor(page, nativeOrigin) {
  await page.goto(new URL("/settings/advanced", nativeOrigin).href);
  await waitForStockUi(page);
  await page.locator(".page-title").getByText("Advanced", { exact: true }).waitFor({
    timeout: 60_000,
  });
  await page.getByRole("button", { name: "Raw", exact: true }).click();
  const rawField = page.locator(".config-raw-field").first();
  await rawField.waitFor({ state: "visible", timeout: 60_000 });
  const editor = rawField.locator("textarea").first();
  if (!(await editor.isVisible())) {
    await rawField
      .getByRole("button", { name: "Toggle raw config redaction", exact: true })
      .click();
  }
  await editor.waitFor({ state: "visible", timeout: 60_000 });
  return editor;
}

function serializeConfig(config) {
  return `${JSON.stringify(config, null, 2)}\n`;
}

function configAccent(config) {
  const accent = config?.ui?.prefs?.accent;
  return typeof accent === "string" ? accent : null;
}

async function saveRawEditor(page) {
  const saveButton = page.locator(".config-raw-actions button.primary").first();
  await saveButton.click();
  await waitFor("raw config save completion", async () => {
    const busy = await saveButton.getAttribute("aria-busy");
    return busy !== "true" && (await saveButton.isDisabled()) ? true : undefined;
  });
}

async function readRawConfig(page, nativeOrigin) {
  const editor = await openRawEditor(page, nativeOrigin);
  const raw = await editor.inputValue();
  return { editor, raw, parsed: JSON.parse(raw) };
}

async function assertReversibleNativeConfigEdit(page, nativeOrigin) {
  const proofColor = `#${randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const { editor, raw: originalRaw, parsed: original } = await readRawConfig(page, nativeOrigin);
  const changed = structuredClone(original);
  changed.ui = {
    ...(changed.ui ?? {}),
    prefs: { ...(changed.ui?.prefs ?? {}), accent: proofColor },
  };
  let restoreNeeded = false;
  try {
    await editor.fill(serializeConfig(changed));
    restoreNeeded = true;
    await saveRawEditor(page);
    const afterSave = await readRawConfig(page, nativeOrigin);
    assert.equal(configAccent(afterSave.parsed), proofColor);
  } finally {
    if (restoreNeeded) {
      const restore = await openRawEditor(page, nativeOrigin);
      await restore.fill(originalRaw);
      await saveRawEditor(page);
      const restored = await readRawConfig(page, nativeOrigin);
      // Stock config writes can stamp native version metadata. Verify the user
      // preference was restored; OCC state is compared in full by the caller.
      assert.equal(configAccent(restored.parsed), configAccent(original));
    }
  }
}

async function leaveNativeAccentDrift(page, nativeOrigin) {
  const driftAccent = `#${randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const { editor, parsed } = await readRawConfig(page, nativeOrigin);
  const drifted = structuredClone(parsed);
  drifted.ui = {
    ...(drifted.ui ?? {}),
    prefs: { ...(drifted.ui?.prefs ?? {}), accent: driftAccent },
  };
  await editor.fill(serializeConfig(drifted));
  await saveRawEditor(page);
  const afterSave = await readRawConfig(page, nativeOrigin);
  assert.equal(configAccent(afterSave.parsed), driftAccent);
  return driftAccent;
}

async function assertManagedNativeConfigWriteRejected(page, nativeOrigin, topology) {
  let saveRequestId;
  let saveResponse;
  // Observe the real raw-editor write and its matching Gateway response; a
  // toast's placement or lifetime must not substitute for rejecting the write.
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      const message = JSON.parse(textFromFrame(frame));
      if (message.method === "config.set") {
        saveRequestId = message.id;
      }
    });
    socket.on("framereceived", (frame) => {
      const message = JSON.parse(textFromFrame(frame));
      if (saveRequestId !== undefined && message.id === saveRequestId) {
        saveResponse = message;
      }
    });
  });
  const { editor, parsed } = await readRawConfig(page, nativeOrigin);
  const originalAccent = configAccent(parsed);
  parsed.ui = {
    ...(parsed.ui ?? {}),
    prefs: {
      ...(parsed.ui?.prefs ?? {}),
      accent: `#${randomUUID().replaceAll("-", "").slice(0, 6)}`,
    },
  };
  await editor.fill(serializeConfig(parsed));
  // The pinned UI renders the policy identifier in the live status text;
  // the status has no accessible name.
  const retryReadOnlySave = page
    .locator("openclaw-settings-save-indicator")
    .getByRole("status")
    .filter({ hasText: /\bOPENCLAW_CONFIG_READONLY\b/ })
    .getByRole("button", { name: "Retry", exact: true })
    .first();
  await retryReadOnlySave.waitFor({ state: "hidden" });
  await page.locator(".config-raw-actions button.primary").first().click();
  const rejected = await waitFor("managed raw-editor write response", () => saveResponse);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error?.message ?? "", /Config is externally managed/);
  await retryReadOnlySave.waitFor();
  assert.equal(await readRuntimeAccent(topology), originalAccent);
}

async function readRuntimeAccent(topology) {
  const raw = await kubectl(
    "exec",
    topology.gatewayPod.metadata.name,
    "--namespace",
    topology.gatewayPlacement,
    "--",
    "node",
    "-e",
    "const fs=require('node:fs');const path=process.env.OPENCLAW_CONFIG_PATH||'/home/node/.openclaw/openclaw.json';const config=JSON.parse(fs.readFileSync(path,'utf8'));const accent=config?.ui?.prefs?.accent;if(accent!==undefined&&typeof accent!=='string')process.exit(2);process.stdout.write(JSON.stringify(accent??null));",
  );
  return JSON.parse(raw);
}

function agentPath(topology, suffix = "") {
  return `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}${suffix}`;
}

async function saveGatewayManagedMode(topology, gatewayManagedMode) {
  const updated = await topology.adminRequest("PATCH", agentPath(topology), {
    configurationId: topology.agent.configurationId,
    gatewayManagedMode,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.error));
  assert.equal(updated.data.gatewayManagedMode, gatewayManagedMode);
  assert.equal(updated.data.activeRevisionId, topology.revision.id);
  topology.agent = { ...topology.agent, ...updated.data };
}

function workspaceFilePath(topology, name) {
  return agentPath(topology, `/workspace/files/${name}`);
}

async function assertStopRedeployPreservesWorkspaceFile(
  topology,
  { expectedManagedAccent, forbiddenRuntimeAccent },
) {
  const filename = "AGENTS.md";
  const content = `Native admin drift recovery proof ${randomUUID()}.\n`;
  const previousRevisionId = topology.revision.id;
  const previousGatewayUid = topology.gatewayPod.metadata.uid;
  const workspacePath = workspaceFilePath(topology, filename);

  const written = await topology.workspaceRequest("PUT", workspacePath, { content });
  assert.equal(written.status, 200, JSON.stringify(written.error));
  assert.deepEqual(written.data, { name: filename, size: Buffer.byteLength(content, "utf8") });

  const beforeStop = await topology.workspaceRequest("GET", workspacePath);
  assert.equal(beforeStop.status, 200, JSON.stringify(beforeStop.error));
  assert.deepEqual(beforeStop.data, { name: filename, content });
  await saveGatewayManagedMode(topology, true);

  const stopEventStart = topology.events.length;
  const stopped = await topology.request("POST", agentPath(topology, "/stop"));
  assert.equal(stopped.status, 202, JSON.stringify(stopped.error));
  assert.equal(stopped.data.desiredRuntimeState, "stopped");
  topology.agent = { ...topology.agent, ...stopped.data };

  await waitFor("worker completion of native-admin stop", () =>
    topology.events
      .slice(stopEventStart)
      .find(
        (event) =>
          event.event === "worker.completed" &&
          event.agentId === topology.agent.id &&
          event.outcome === "success",
      ),
  );
  const stoppedAgent = await topology.request("GET", agentPath(topology));
  assert.equal(stoppedAgent.status, 200, JSON.stringify(stoppedAgent.error));
  assert.equal(stoppedAgent.data.desiredRuntimeState, "stopped");
  topology.agent = { ...topology.agent, ...stoppedAgent.data };

  const stoppedRead = await topology.workspaceRequest("GET", workspacePath);
  assert.notEqual(
    stoppedRead.status,
    200,
    "stopped Agent workspace files must not masquerade as an active native workspace",
  );

  const deployEventStart = topology.events.length;
  const redeployed = await topology.request("POST", agentPath(topology, "/deploy"), {
    development: true,
  });
  assert.equal(redeployed.status, 202, JSON.stringify(redeployed.error));
  assert.equal(redeployed.data.gatewayManagedMode, true);
  assert.notEqual(
    redeployed.data.id,
    previousRevisionId,
    "redeploy after stop must create a fresh active revision",
  );

  const runningAgent = await waitFor(
    `native-admin drift revision ${redeployed.data.id} activation`,
    async () => {
      const observed = await topology.request("GET", agentPath(topology));
      assert.equal(observed.status, 200, JSON.stringify(observed.error));
      return observed.data.activeRevisionId === redeployed.data.id &&
        observed.data.desiredRuntimeState === "running"
        ? observed.data
        : undefined;
    },
  );
  await waitFor(`worker completion of native-admin drift revision ${redeployed.data.id}`, () =>
    topology.events
      .slice(deployEventStart)
      .find(
        (event) =>
          event.event === "worker.completed" &&
          event.revisionId === redeployed.data.id &&
          event.outcome === "success",
      ),
  );
  topology.agent = { ...topology.agent, ...runningAgent };
  topology.revision = redeployed.data;
  topology.gatewayPod = await waitForReadyGatewayPod(
    topology,
    topology.revision.id,
    previousGatewayUid,
  );
  if (typeof topology.refreshGatewayUrl === "function") {
    topology.gatewayUrl = await topology.refreshGatewayUrl();
  }
  const runtimeAccent = await readRuntimeAccent(topology);
  assert.equal(
    runtimeAccent,
    expectedManagedAccent,
    "OCE redeploy must restore the managed runtime config after native admin drift",
  );
  assert.notEqual(
    runtimeAccent,
    forbiddenRuntimeAccent,
    "OCE redeploy must not preserve native admin config drift",
  );

  const afterRedeploy = await topology.workspaceRequest("GET", workspacePath);
  assert.equal(afterRedeploy.status, 200, JSON.stringify(afterRedeploy.error));
  assert.deepEqual(afterRedeploy.data, { name: filename, content });
}

async function assertNativeAdminAudit(topology) {
  const expectedActions = [
    "openclaw.agents.native_admin.websocket.connect",
    "openclaw.agents.native_admin.websocket.close",
  ];
  const actions = await waitFor("human-attributable native admin audit events", async () => {
    const result = await topology.observerPool.query(
      `SELECT action, actor_id, outcome, details->'__occAuditMetadata'->'actor' AS actor
       FROM occ.audit_events
       WHERE namespace_id = $1
         AND resource_kind = 'agent'
         AND resource_id = $2
         AND action = ANY($3::text[])
       ORDER BY occurred_at, id`,
      [topology.agent.namespaceId, topology.agent.id, expectedActions],
    );
    const found = new Map(result.rows.map((row) => [row.action, row]));
    return expectedActions.every((action) => found.has(action)) ? found : undefined;
  });
  for (const [action, row] of actions) {
    assert.equal(row.outcome, "success", `${action} audit outcome`);
    assert.ok(row.actor_id, `${action} audit must retain a human actor id`);
    assert.equal(row.actor?.principalId, row.actor_id, `${action} audit actor metadata`);
  }
}

async function assertDeviceNotEnrolled(topology, deviceId) {
  if (deviceId === undefined) {
    return;
  }
  // Inspect only enrollment metadata in the running Gateway's database. Do not
  // export device tokens, public keys, or other runtime state into test output.
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/home/node/.openclaw/state/openclaw.sqlite", { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const row = db.prepare("SELECT approved_scopes_json FROM device_pairing_paired WHERE device_id = ?").get(${JSON.stringify(deviceId)});
      process.stdout.write(JSON.stringify({ enrolled: !!row, scopes: row ? JSON.parse(row.approved_scopes_json) : [] }));
    } finally { db.close(); }
  `;
  const result = JSON.parse(
    await kubectl(
      "exec",
      topology.gatewayPod.metadata.name,
      "--namespace",
      topology.gatewayPlacement,
      "--",
      "node",
      "-e",
      script,
    ),
  );
  assert.equal(result.enrolled, false, "delegated browser access must not enroll a device");
}

// Use the public Gateway protocol on a fresh real connection. No in-page stores
// or test-only native hooks may stand in for the authenticated profile response.
async function nativeRpc(page, method, params = {}) {
  return page.evaluate(
    ({ method, params }) =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(globalThis.location.origin.replace(/^http/, "ws"));
        const timer = setTimeout(() => {
          socket.close();
          reject(new Error(`Gateway ${method} timed out`));
        }, 15000);
        let auth;
        const finish = (response) => {
          clearTimeout(timer);
          socket.close();
          resolve({ auth, response });
        };
        socket.onerror = () => {
          clearTimeout(timer);
          reject(new Error(`Gateway ${method} connection failed`));
        };
        socket.onmessage = ({ data }) => {
          const message = JSON.parse(data);
          if (message.type === "event" && message.event === "connect.challenge") {
            socket.send(
              JSON.stringify({
                type: "req",
                id: "connect",
                method: "connect",
                params: {
                  minProtocol: 4,
                  maxProtocol: 4,
                  client: {
                    id: "gateway-client",
                    version: "1.0.0",
                    platform: "browser",
                    mode: "backend",
                  },
                  role: "operator",
                  scopes: ["operator.admin"],
                  caps: [],
                  commands: [],
                },
              }),
            );
          } else if (message.type === "res" && message.id === "connect") {
            if (!message.ok) {
              finish(message);
              return;
            }
            auth = message.payload.auth;
            socket.send(JSON.stringify({ type: "req", id: "proof", method, params }));
          } else if (message.type === "res" && message.id === "proof") {
            finish(message);
          }
        };
      }),
    { method, params },
  );
}

async function nativePreferences(page, keys) {
  const { response } = await nativeRpc(page, "users.prefs.get", { keys });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.equal(response.payload.status, "ok");
  return response.payload.entries;
}

async function prepareExistingCreditPreference(page, enabled) {
  const keys = ["git.coauthor.organization", "git.coauthor.enabled"];
  assert.equal((await nativePreferences(page, keys))["git.coauthor.organization"], undefined);
  const { response } = await nativeRpc(page, "users.prefs.set", {
    entries: { "git.coauthor.enabled": enabled },
    expectedEntries: { "git.coauthor.organization": null },
  });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.equal(response.payload.status, "ok");
  assert.equal((await nativePreferences(page, keys))["git.coauthor.enabled"], enabled);
}

async function assertOrganizationCredit(page, name, email, enabled = false) {
  const entries = await nativePreferences(page, [
    "git.coauthor.organization",
    "git.coauthor.enabled",
  ]);
  assert.equal(entries["git.coauthor.organization"]?.name, name);
  assert.equal(entries["git.coauthor.organization"]?.email, email);
  assert.equal(entries["git.coauthor.enabled"], enabled, "Git credit follows disclosure consent");
}

async function openNativeProfileSettings(page, { name, email, creditEnabled }) {
  await page.goto(new URL("/settings/profile", page.url()).href, { waitUntil: "domcontentloaded" });
  await waitForStockUi(page);
  const displayName = page.getByRole("textbox", { name: "Display name", exact: true });
  await waitFor("the verified display name in Profile", async () => {
    return (await displayName.isVisible()) && (await displayName.inputValue()) === name;
  });
  const ssoEmail = page.locator(".settings-row").filter({
    has: page.getByText("SSO email", { exact: true }),
  });
  await ssoEmail.getByText(email, { exact: true }).waitFor({ state: "visible", timeout: 60_000 });
  const credit = page.getByRole("switch", { name: "Git co-author credit", exact: true });
  await waitFor(
    "Git co-author credit preference in Profile",
    async () => (await credit.isEnabled()) && (await credit.isChecked()) === creditEnabled,
  );
  return credit;
}

async function nativeProfile(page, scope) {
  const { auth, response } = await nativeRpc(page, "users.self");
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.deepEqual(auth.scopes, [scope]);
  assert.equal(
    Boolean(auth.deviceToken),
    false,
    "delegated access must not issue a reusable token",
  );
  const profile = response.payload.profile;
  assert.equal(typeof profile.id, "string");
  assert.ok(profile.id.length > 0);
  return profile;
}

async function assertNativeAttribution(page, terminalFrame, profileId, marker) {
  const sessionKey = JSON.parse(textFromFrame(terminalFrame)).payload.sessionKey;
  const listed = await nativeRpc(page, "sessions.list", { creatorId: profileId, limit: 100 });
  assert.equal(listed.response.ok, true, JSON.stringify(listed.response.error));
  const session = listed.response.payload.sessions.find((entry) => entry.key === sessionKey);
  assert.ok(session, "the real browser-created session must be listed for its native creator");
  assert.equal(session.createdActor.type, "human");
  // The public session row projects persisted provenance into a typed identity.
  assert.deepEqual(session.createdActor.identity, { type: "profile", id: profileId });
  assert.equal(session.createdActor.id, profileId);
  const history = await nativeRpc(page, "chat.history", { sessionKey, limit: 100 });
  assert.equal(history.response.ok, true, JSON.stringify(history.response.error));
  const userMessage = history.response.payload.messages.find(
    (message) => message.role === "user" && JSON.stringify(message.content).includes(marker),
  );
  assert.ok(userMessage, "the persisted transcript must include the submitted user turn");
  assert.deepEqual(userMessage.__openclaw.senderIdentity, { type: "profile", id: profileId });
}

async function assertSharedNativeSessions(context, { topology, browser, ingress, status, media }) {
  // Enrollment is a precondition: this existing Role permits Installation discovery,
  // but no Namespace or Agent access. Sharing itself uses ordinary policy APIs.
  const readerRoleId = `role-native-reader-${randomUUID()}`;
  await topology.observerPool.query(
    "INSERT INTO occ.iam_roles (id, name, permissions) VALUES ($1, $2, $3)",
    [
      readerRoleId,
      "Installation reader",
      JSON.stringify([{ action: "read", resourceKind: "installation" }]),
    ],
  );
  const namespacePath = `/namespaces/${topology.agent.namespaceId}`;
  const policyPath = `${namespacePath}/iam`;
  const roles = [];
  for (const [name, permissions] of [
    ["Namespace discovery", [{ action: "read", resourceKind: "namespace" }]],
    [
      "Shared native administration",
      [
        { action: "read", resourceKind: "agent" },
        { action: "administer", resourceKind: "agent" },
      ],
    ],
    [
      "Agent chat",
      [
        { action: "read", resourceKind: "agent" },
        { action: "interact", resourceKind: "agent" },
      ],
    ],
    ["Agent reader", [{ action: "read", resourceKind: "agent" }]],
  ]) {
    const role = await topology.adminRequest("POST", `${policyPath}/roles`, { name, permissions });
    assert.equal(role.status, 201);
    roles.push(role.data);
  }
  const sibling = await topology.adminRequest("POST", `${namespacePath}/agents`, {
    name: `private-sibling-${randomUUID()}`,
    executionMode: topology.agent.executionMode,
    configurationId: topology.agent.configurationId,
  });
  assert.equal(sibling.status, 201, JSON.stringify(sibling.error));
  const people = [];
  const deniedProbes = [];
  let readerPage;
  async function nativeProbe(page, expectedStatus, origin = status.origin) {
    const probe = `native-access-${randomUUID()}`;
    const probePage = await page.context().newPage();
    try {
      const response = await probePage.goto(`${origin}/healthz?probe=${probe}`);
      assert.equal(response.status(), expectedStatus);
      return probe;
    } finally {
      await probePage.close();
    }
  }
  async function assertNativeDenied(page) {
    deniedProbes.push(await nativeProbe(page, 403));
  }
  for (const label of ["reader", "operator", "withdrawn", "unaffected"]) {
    const credentials = {
      email: `native-${label}-${randomUUID()}@example.test`,
      password: `native-sharing-${randomUUID()}`,
    };
    const account = await topology.adminRequest("POST", "/api/auth/accounts", {
      ...credentials,
      name: label,
      roleId: readerRoleId,
    });
    assert.equal(account.status, 201);
    let agentBinding;
    for (const [resourceKind, resourceId, roleId] of [
      ["namespace", topology.agent.namespaceId, roles[0].id],
      [
        "agent",
        topology.agent.id,
        roles[{ reader: 3, operator: 2, withdrawn: 1, unaffected: 1 }[label]].id,
      ],
    ]) {
      const binding = await topology.adminRequest("POST", `${policyPath}/access-bindings`, {
        subjectKind: "identity",
        subjectId: account.data.principalId,
        resourceKind,
        resourceId,
        roleId,
      });
      assert.equal(binding.status, 201);
      if (resourceKind === "agent") {
        agentBinding = binding.data;
      }
    }
    const personContext = await browser.newContext();
    context.after(() => personContext.close());
    const frames = [];
    const deviceIds = new Map();
    personContext.on("page", (observedPage) =>
      observedPage.on("websocket", (socket) => {
        if (new URL(socket.url()).origin === status.origin.replace(/^http/, "ws")) {
          socket.on("framesent", (frame) => {
            const message = JSON.parse(textFromFrame(frame));
            if (message.method === "connect") {
              deviceIds.set(socket, message.params?.device?.id);
            }
          });
          socket.on("framereceived", (frame) =>
            frames.push({ ...frame, socket, page: observedPage }),
          );
        }
      }),
    );
    const page = await personContext.newPage();
    await page.goto(new URL(agentDetailPath(topology), ingress.origin).href);
    await login(page, credentials);
    // Login keeps the Console URL while its cookie request is pending. Observe
    // the authenticated Agent render before sending requests as this person.
    await page.getByRole("heading", { name: topology.agent.name, exact: true }).waitFor();
    const request = (path) =>
      page.evaluate(async (pathname) => {
        const response = await fetch(pathname);
        return { status: response.status, body: await response.json() };
      }, path);
    const listed = await request(`${namespacePath}/agents`);
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.body.data.map(({ id }) => id),
      [topology.agent.id],
    );
    for (const path of [
      `${namespacePath}/agents/${sibling.data.id}`,
      `${namespacePath}/configurations/${topology.agent.configurationId}`,
      `${policyPath}/roles`,
    ]) {
      assert.equal((await request(path)).status, 403);
    }
    if (label === "reader") {
      assert.equal(
        (await request(`${namespacePath}/agents/${topology.agent.id}/native-admin`)).status,
        403,
      );
      await assertNativeDenied(page);
      readerPage = page;
      continue;
    }
    if (label === "operator") {
      const access = await request(`${namespacePath}/agents/${topology.agent.id}/native-admin`);
      assert.equal(access.status, 200);
      assert.equal(access.body.data.mode, "chat");
      const siblingTarget = nativeAdminTarget({
        publicOrigin: ingress.origin,
        installationId: topology.installation.id,
        agent: sibling.data,
        domain: new URL(status.origin).hostname.split(".").slice(1).join("."),
      });
      deniedProbes.push(await nativeProbe(page, 403, siblingTarget.origin));
      const nativePage = await openNativeAdminConsole(page, status.origin, "chat");
      const profile = await nativeProfile(nativePage, "operator.sessions.write");
      // Load the bookmarked main chat before the operator starts their first session.
      const mainChat = new URL("/chat/main", status.origin);
      // The public reader probes the signed-in session before opening its private document.
      const entry = new URL("/__openclaw__/session-entry", status.origin);
      entry.searchParams.set("path", mainChat.pathname);
      const [document, bookmark] = await Promise.all([
        nativePage.waitForResponse(
          (response) =>
            response.url() === entry.href &&
            response.request().isNavigationRequest() &&
            response.frame() === nativePage.mainFrame(),
          { timeout: 60_000 },
        ),
        nativePage.goto(mainChat.href, { waitUntil: "commit" }),
      ]);
      assert.equal(bookmark?.url(), mainChat.href, "main chat bookmark URL");
      assert.equal(document.status(), 200, "authenticated main chat document");
      await waitForStockUi(nativePage);
      await nativePage.waitForFunction(
        () => {
          const { routeReady, sessionKey } = globalThis.openclawControlUi.snapshot();
          return routeReady && sessionKey === "agent:main:main";
        },
        undefined,
        { timeout: 60_000 },
      );
      const composer = nativePage.locator(".agent-chat__composer-combobox > textarea").first();
      await composer.fill("", { timeout: 60_000 });
      assert.equal(new URL(nativePage.url()).pathname, mainChat.pathname);

      const marker = `operator-chat-${randomUUID()}`;
      const terminal = await submitChatTurnWithAssistantProof(nativePage, marker, frames, waitFor);
      await assertNativeAttribution(nativePage, terminal, profile.id, marker);
      // Direct native requests exercise server enforcement even if an operator bypasses
      // hidden UI controls or asks for administrative scopes in a raw connect frame.
      await assertChatAdministrationDenied(nativePage);
      await nativePage.screenshot({
        path: join(media, "operator-browser-chat.png"),
        fullPage: true,
      });
      continue;
    }
    // Configuration remains denied, but exact Agent administer must still launch
    // the regular native UI. A fixture URL must not stand in for the Console link.
    const nativePage = await openNativeAdminConsole(page, status.origin);
    const profile = await nativeProfile(nativePage, "operator.admin");
    const marker = `sharing-${label}-${randomUUID()}`;
    const terminalFrame = await recordNativeChatTurn(
      nativePage,
      marker,
      frames,
      media,
      `shared-${label}`,
    );
    await assertNativeAttribution(nativePage, terminalFrame, profile.id, marker);
    // Bind withdrawal to the connection that delivered the real assistant reply.
    // Records from previous page navigations do not establish a current stream.
    const socket = terminalFrame.socket;
    assert.ok(socket && !socket.isClosed(), "recipient has a confirmed active native stream");
    const hello = frames
      .filter((frame) => frame.socket === socket)
      .map((frame) => JSON.parse(textFromFrame(frame)))
      .find((message) => message.payload?.type === "hello-ok");
    assert.ok(hello, "the model turn used a successful stock UI connection");
    assert.equal(
      Boolean(hello.payload.auth.deviceToken),
      false,
      "stock UI receives no reusable device token",
    );
    const deviceId = deviceIds.get(socket);
    // The browser can present a device key, but delegation must not persist a
    // reusable device grant that survives OCC withdrawal or session expiry.
    await assertDeviceNotEnrolled(topology, deviceId);
    if (label === "withdrawn") {
      await nativePage.screenshot({
        path: join(media, "native-chat-before-withdrawal.png"),
        fullPage: true,
      });
    }
    people.push({
      page,
      deviceId,
      profileId: profile.id,
      request,
      nativePage,
      frames,
      socket,
      agentBinding,
      credentials,
      userId: account.data.id,
      principalId: account.data.principalId,
    });
  }
  const [withdrawn, unaffected] = people;
  assert.notEqual(
    withdrawn.profileId,
    unaffected.profileId,
    "people have distinct native profiles",
  );
  await assertNativeDenied(readerPage);
  assert.equal(withdrawn.socket.isClosed(), false);
  assert.equal(unaffected.socket.isClosed(), false);
  // Observe real existing sockets before policy mutation. No artificial abort,
  // changed cookie, Gateway stop or page navigation may manufacture this close.
  const started = performance.now();
  await Promise.all([
    withdrawn.socket.waitForEvent("close", { timeout: 30_000 }),
    (async () => {
      const revoked = await topology.adminRequest(
        "DELETE",
        `${policyPath}/access-bindings/${withdrawn.agentBinding.id}`,
      );
      assert.equal(revoked.status, 204);
      assert.equal(
        (await withdrawn.request(`${namespacePath}/agents/${topology.agent.id}`)).status,
        403,
      );
    })(),
  ]).catch(async (error) => {
    try {
      const audit = await topology.observerPool.query(
        `SELECT action, details->'nativeAdmin'->>'closeReason' AS reason
         FROM occ.audit_events WHERE actor_id = $1 AND resource_id = $2
         AND action LIKE 'openclaw.agents.native_admin.%' ORDER BY occurred_at`,
        [withdrawn.principalId, topology.agent.id],
      );
      context.diagnostic(`withdrawal audit: ${JSON.stringify(audit.rows)}`);
    } catch {
      // Preserve the withdrawal failure if its audit diagnostic also fails.
    }
    throw error;
  });
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs <= 30_000, `policy withdrawal closed native streams in ${elapsedMs} ms`);
  assert.ok(!unaffected.socket.isClosed(), "other person's existing streams stay open");
  await waitFor("the withdrawn human's authorization-denied socket audit", async () => {
    const audit = await topology.observerPool.query(
      `SELECT id FROM occ.audit_events WHERE actor_id = $1 AND resource_id = $2
       AND action = 'openclaw.agents.native_admin.websocket.close'
       AND details->'nativeAdmin'->>'closeReason' = 'authorization_denied'`,
      [withdrawn.principalId, topology.agent.id],
    );
    return audit.rowCount > 0 ? true : undefined;
  });
  assert.equal(
    (await withdrawn.request(`${namespacePath}/agents/${topology.agent.id}`)).status,
    403,
  );
  assert.equal(
    (await unaffected.request(`${namespacePath}/agents/${topology.agent.id}`)).status,
    200,
  );
  assert.equal((await withdrawn.request(namespacePath)).status, 200, "discovery grant remains");
  await assertDeviceNotEnrolled(topology, withdrawn.deviceId);
  await assertNativeDenied(withdrawn.page);

  // Restoring only chat access must reuse the person while applying the
  // current lower scope; neither deployment nor the old admin connection grants it.
  const regranted = await topology.adminRequest("POST", `${policyPath}/access-bindings`, {
    subjectKind: "identity",
    subjectId: withdrawn.principalId,
    resourceKind: "agent",
    resourceId: topology.agent.id,
    roleId: roles[2].id,
  });
  assert.equal(regranted.status, 201, JSON.stringify(regranted.error));
  await withdrawn.nativePage.reload({ waitUntil: "domcontentloaded" });
  await waitForStockUi(withdrawn.nativePage);
  assert.equal(
    (await nativeProfile(withdrawn.nativePage, "operator.sessions.write")).id,
    withdrawn.profileId,
    "regrant reuses the existing native profile with current permissions",
  );
  await assertChatAdministrationDenied(withdrawn.nativePage);
  const lastReply = await submitChatTurnWithAssistantProof(
    unaffected.nativePage,
    `sharing-after-withdrawal-${randomUUID()}`,
    unaffected.frames,
    waitFor,
  );
  context.diagnostic(
    `Selective sharing withdrawal closed the confirmed native stream in ${Math.ceil(elapsedMs)} ms; the other recipient completed a subsequent real model turn.`,
  );

  // Expire only this new user's single session. The scalar subquery rejects an
  // ambiguous fixture. Leave the native tab, its cookies, and all grants alone.
  const { nativePage, userId } = unaffected;
  assert.equal(lastReply.page, nativePage);
  assert.equal(lastReply.socket.isClosed(), false);
  const [, health] = await Promise.all([
    lastReply.socket.waitForEvent("close", { timeout: 45_000 }),
    nativePage.waitForResponse(status.origin + "/healthz", { timeout: 45_000 }),
    topology.observerPool
      .query(
        `UPDATE occ.session SET expires_at = clock_timestamp() - interval '1 second'
         WHERE id = (SELECT id FROM occ.session WHERE user_id = $1)`,
        [userId],
      )
      .then(({ rowCount }) => assert.equal(rowCount, 1, "expired this recipient's session")),
  ]);
  assert.equal(health.status(), 403, "the open native tab observed the session refusal");
  await assertDeviceNotEnrolled(topology, unaffected.deviceId);
  await assertNativeDenied(unaffected.page);

  // The refused reconnect opens the Agent UI's sign-in dialog; Sign in opens the root in a
  // new tab while the first tab keeps its conversation.
  const dialog = nativePage
    .locator("openclaw-modal-dialog")
    .filter({ hasText: "Sign in to continue loading content" });
  await dialog.waitFor({ timeout: 45_000 });
  const rootLoad = nativePage.context().waitForEvent("response", {
    predicate: (response) =>
      response.url() === status.url && response.request().isNavigationRequest(),
    timeout: 15_000,
  });
  const [signInPage] = await Promise.all([
    nativePage.context().waitForEvent("page", { timeout: 15_000 }),
    dialog.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 15_000 }),
  ]);
  const root = await rootLoad;
  assert.equal(root.frame().page(), signInPage, "Sign in loads the root in the new tab");
  assert.equal(root.status(), 302);
  const agentKey = status.host.split(".")[0].slice("agent-".length);
  // Console removes the fragment before showing sign-in. Check the redirect itself.
  assert.equal(
    await root.headerValue("location"),
    ingress.origin + "/console/#native-agent=" + agentKey,
  );
  const [resolved] = await Promise.all([
    signInPage.waitForResponse(ingress.origin + "/native-admin/return/" + agentKey),
    login(signInPage, unaffected.credentials),
  ]);
  assert.equal(resolved.status(), 200);
  const { agentId, namespaceId } = (await resolved.json()).data;
  assert.equal(agentId, topology.agent.id);
  assert.equal(namespaceId, topology.agent.namespaceId);
  await signInPage.close();

  // Back on the first tab, focus or Check again rechecks access and closes the dialog; the
  // tab then reconnects on its own.
  await nativePage.bringToFront();
  const checkAgain = dialog.getByRole("button", { name: "Check again", exact: true });
  await waitFor("the first tab to recheck access and close the sign-in dialog", async () => {
    if ((await dialog.count()) === 0) {
      return true;
    }
    await checkAgain.click({ timeout: 2_000 }).catch(() => {});
    return undefined;
  });
  await waitFor("a live Gateway hello on the first tab after signing back in", () =>
    unaffected.frames.find(
      (frame) =>
        frame.page === nativePage &&
        !frame.socket.isClosed() &&
        JSON.parse(textFromFrame(frame)).payload?.type === "hello-ok",
    ),
  );
  assert.equal(
    (await nativeProfile(nativePage, "operator.admin")).id,
    unaffected.profileId,
    "signing back in retains the same native person",
  );
  // A positive ingress-log control proves the observer sees real upstream I/O.
  // Denied requests precede it and must never reach Envoy or the native Gateway.
  const allowedProbe = await nativeProbe(nativePage, 200);
  const routing = topology.workspaceGateway.routing;
  const ingressLog = await waitFor("authorized native probe in Envoy access log", async () => {
    const log = await kubectl(
      "logs",
      "--namespace",
      routing.envoyNamespace,
      "--selector",
      `gateway.envoyproxy.io/owning-gateway-namespace=${topology.platformNamespace},gateway.envoyproxy.io/owning-gateway-name=${routing.gatewayName}`,
      "--all-containers=true",
      "--tail=-1",
    );
    return log.includes(allowedProbe) ? log : undefined;
  });
  for (const deniedProbe of deniedProbes) {
    assert.equal(
      ingressLog.includes(deniedProbe),
      false,
      "refused native request reached upstream",
    );
  }
  context.diagnostic(
    "Read-only and revoked callers were refused before upstream I/O; distinct native people owned their browser sessions and transcript turns. Regrant preserved the profile with operator-only scopes, sign-in preserved the other profile, and neither browser received a device grant.",
  );
}

async function delegationSecret(topology) {
  const name = topology.gatewayPod.spec.volumes.find(
    (volume) => volume.name === "browser-delegation",
  )?.secret?.secretName;
  assert.ok(name, "the real Gateway must mount its revision delegation Secret");
  const secret = await resource("secret", name, topology.gatewayPlacement);
  assert.equal(secret.metadata.labels?.["openclaw.dev/agent"], topology.agent.id);
  assert.equal(secret.metadata.labels?.["openclaw.dev/revision"], topology.revision.id);
  assert.equal(secret.immutable, true);
  assert.equal(secret.type, "Opaque");
  assert.equal(Object.keys(secret.data).join(), "browser-key");
  const key = Buffer.from(secret.data["browser-key"], "base64").toString("utf8");
  assert.equal(/^[a-f0-9]{64}$/.test(key), true, "delegation credential has the supported format");
  return { secret, key };
}

function boundaryProbe(
  topology,
  key,
  {
    browser = true,
    authenticated = true,
    readProfile = true,
    identity = "oce:v1:" + "a".repeat(64),
  } = {},
) {
  const routing = topology.workspaceGateway.routing;
  const authority = routing.endpointPort
    ? `${routing.hostname}:${routing.endpointPort}`
    : routing.hostname;
  return runControllerProbe(topology, {
    action: "browser-boundary",
    url: `wss://${authority}${browser ? "/native-browser" : ""}/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    ...(authenticated ? { apiKey: topology.workspaceGateway.apiKey } : {}),
    readProfile,
    extraHeaders: {
      "x-occ-identity": identity,
      "x-openclaw-scopes": "operator.admin",
      ...(key === undefined ? {} : { "x-occ-browser-key": key }),
    },
  });
}

async function assertDelegationDenied(topology, key, description) {
  const result = await boundaryProbe(topology, key);
  assert.equal(result.connected, false, description);
  assert.equal(result.authReason, "trusted_proxy_delegation_denied", description);
}

async function assertRevisionDelegationBoundaries(context, topology) {
  const { key } = await delegationSecret(topology);
  const valid = await boundaryProbe(topology, key);
  assert.equal(valid.connected, true, "the active revision accepts its actual credential");
  assert.ok(valid.profileId);
  assert.deepEqual(valid.scopes, ["operator.admin"]);
  assert.equal(valid.deviceTokenIssued, false);
  await assertDelegationDenied(
    topology,
    undefined,
    "reserved subjects require a delegation credential",
  );
  await assertDelegationDenied(
    topology,
    "b".repeat(64),
    "a forged credential must not create a person",
  );

  // This is an untrusted request at the real Envoy listener, not an authorized
  // machine call: even possession of a revision key cannot bypass edge auth.
  const external = await boundaryProbe(topology, key, { authenticated: false });
  assert.equal(external.connected, false);
  assert.ok(
    [401, 403].includes(external.httpStatus),
    "external reserved identity spoofing must fail at Envoy",
  );
  const machine = await boundaryProbe(topology, key, { browser: false });
  assert.equal(machine.connected, true, "authorized machine routing remains available");
  assert.deepEqual(machine.scopes, ["operator.admin"]);
  assert.equal(machine.deviceTokenIssued, false);
  assert.ok(machine.profileId, "the routed machine identity resolves its native profile");
  assert.notEqual(
    machine.profileId,
    valid.profileId,
    "the machine route must strip browser identity and credential headers",
  );
  // The service key authorizes machine traffic only on the machine path.
  // A machine identity on the browser path would skip native delegation.
  const misplaced = await boundaryProbe(topology, undefined, { identity: "occ-workspace-files" });
  assert.equal(misplaced.connected, false);
  assert.equal(misplaced.httpStatus, 404);
  const connection = await topology.workspaceGateway.connect(topology);
  await connection.assertSecurity();

  // Provision another real Agent with an independent revision Secret. The
  // existing model Secret is referenced through the API, never copied here.
  const configuration = await topology.adminRequest(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`,
  );
  assert.equal(configuration.status, 200);
  const admitted = await topology.adminRequest(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/provision`,
    {
      requestId: `req_${randomUUID()}`,
      name: `delegation-boundary-${randomUUID()}`,
      development: true,
      executionMode: "dedicated",
      harnessAuth: topology.agent.harnessAuth,
      nativeAdmin: true,
      configuration: {
        kind: "agent",
        values: configuration.data.values,
        ...(configuration.data.secretBindings
          ? { secretBindings: configuration.data.secretBindings }
          : {}),
      },
    },
  );
  assert.equal(admitted.status, 202, "the sibling Agent must be provisioned through OCC");
  const provisioned = await waitFor("sibling Agent provisioning", async () => {
    const result = await topology.adminRequest("GET", admitted.data.provisioning.url);
    assert.equal(result.status, 200);
    assert.notEqual(result.data.status, "failed", "sibling provisioning failed");
    return result.data.revisionId ? result.data : undefined;
  });
  const base = `/namespaces/${topology.agent.namespaceId}/agents/${provisioned.agentId}`;
  try {
    const agent = await topology.adminRequest("GET", base);
    const revision = await topology.adminRequest(
      "GET",
      `${base}/revisions/${provisioned.revisionId}`,
    );
    assert.equal(agent.status, 200);
    assert.equal(revision.status, 200);
    const sibling = { ...topology, agent: agent.data, revision: revision.data };
    sibling.gatewayPod = await waitForReadyGatewayPod(sibling, revision.data.id);
    const siblingKey = (await delegationSecret(sibling)).key;
    assert.equal(siblingKey === key, false, "different Agents must have independent credentials");
    await waitFor("sibling native route and profile", async () => {
      const probe = await boundaryProbe(sibling, siblingKey);
      return probe.connected === true && Boolean(probe.profileId);
    });
    await assertDelegationDenied(sibling, key, "another Agent's real credential must be rejected");
    await assertDelegationDenied(
      topology,
      siblingKey,
      "credential isolation must hold in both directions",
    );
  } finally {
    const removed = await topology.adminRequest("DELETE", base);
    assert.equal(removed.status, 202, "the sibling Agent must enter normal deletion");
  }
  context.diagnostic(
    "Real Envoy/native routes accepted their own revision credential and rejected absent, forged and cross-Agent credentials; unauthenticated edge spoofing and direct network access were denied.",
  );
  return key;
}

// An activation that never completes leaves the active revision's route without its browser
// rules, and Envoy then answers 404. Reproduce that state on the real route: OCC must refuse
// access instead of reporting it available, and recover when the same rules return. The API
// reads the route with its scoped tenant role, so this also proves that grant.
async function assertBrowserRouteRecovery(context, topology, nativePage) {
  const route = await resource("httproute", topology.gatewayServiceName, topology.gatewayPlacement);
  const isBrowserRule = (rule) =>
    rule.matches?.some((match) => match.path?.value?.startsWith("/native-browser/")) === true;
  const published = route.spec.rules;
  assert.equal(
    published.filter(isBrowserRule).length,
    2,
    "activation publishes the exact and prefix browser rules",
  );
  const replaceRules = (rules) =>
    kubectl(
      "patch",
      "httproute",
      route.metadata.name,
      "--namespace",
      topology.gatewayPlacement,
      "--type=json",
      "--patch",
      JSON.stringify([{ op: "replace", path: "/spec/rules", value: rules }]),
    );
  const access = () =>
    topology.adminRequest(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/native-admin`,
    );
  const health = () =>
    nativePage.evaluate(async () => {
      const response = await fetch("/healthz");
      return {
        status: response.status,
        error: response.ok ? undefined : (await response.json()).error,
      };
    });
  assert.equal((await health()).status, 200, "the signed-in native health request is authorized");
  // Only the two browser rules of this test-owned route are withdrawn; restore the same rules.
  try {
    await replaceRules(published.filter((rule) => !isBrowserRule(rule)));
    for (let attempt = 0; attempt < 2; attempt++) {
      const refusedAccess = await access();
      assert.equal(refusedAccess.status, 503, "unpublished browser rules must refuse access");
      assert.equal(refusedAccess.error?.code, "DEPENDENCY_UNAVAILABLE");
      // The proxy must refuse before it reaches a route that would answer 404.
      const refused = await health();
      assert.equal(refused.status, 503, "the native proxy must refuse an unpublished route");
      assert.equal(refused.error?.code, "DEPENDENCY_UNAVAILABLE");
      context.diagnostic(
        `browser rules withdrawn: status API ${refusedAccess.status} ${refusedAccess.error?.code}, Agent host ${refused.status} ${refused.error?.code}`,
      );
    }
  } finally {
    await replaceRules(published);
  }
  await waitFor("native access after the browser rules return", async () => {
    const restored = await access();
    return restored.status === 200 && restored.data.status === "available";
  });
  // Envoy programs the restored rules after the API can read them.
  await waitFor(
    "native health through the restored browser rules",
    async () => (await health()).status === 200,
  );
  context.diagnostic("browser rules restored: status API available, Agent host 200");
}

async function assertDelegationSecretRecovery(topology, nativePage, profileId) {
  const { secret, key } = await delegationSecret(topology);
  const { applyManifest } = createKubernetesClient({ selection: explicitK3dSelection() });
  const health = () =>
    nativePage.evaluate(async () => {
      const response = await fetch("/healthz");
      return {
        status: response.status,
        error: response.ok ? undefined : (await response.json()).error,
      };
    });
  assert.equal((await health()).status, 200, "the signed-in native health request is authorized");
  // The Pod retains its mounted bytes while lookup is unavailable. Only the
  // exact test-owned immutable Secret is removed; restore the same material.
  try {
    await kubectl(
      "delete",
      "secret",
      secret.metadata.name,
      "--namespace",
      topology.gatewayPlacement,
      "--wait=true",
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await topology.adminRequest(
        "GET",
        `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/native-admin`,
      );
      assert.equal(access.status, 503, "credential lookup failure must refuse access");
      assert.equal(access.error?.code, "DEPENDENCY_UNAVAILABLE");
      // Both public surfaces retain main’s dependency classification. The error
      // must not disclose the missing Secret or grant machine access.
      const refused = await health();
      assert.equal(
        refused.status,
        503,
        "the native proxy must not fall back to machine credentials",
      );
      assert.equal(
        Object.keys(refused.error ?? {})
          .sort()
          .join(",") === "code,message" &&
          refused.error.code === "DEPENDENCY_UNAVAILABLE" &&
          refused.error.message === "A required platform dependency is unavailable.",
        true,
        "Agent-host refusal must contain only the canonical dependency error",
      );
      const recreated = await kubectl(
        "get",
        "secret",
        secret.metadata.name,
        "--namespace",
        topology.gatewayPlacement,
        "--ignore-not-found",
        "-o",
        "name",
      );
      assert.equal(recreated.trim(), "", "browser access must not reissue a missing Secret");
    }
  } finally {
    await applyManifest(
      JSON.stringify({
        apiVersion: secret.apiVersion,
        kind: secret.kind,
        metadata: {
          name: secret.metadata.name,
          namespace: secret.metadata.namespace,
          labels: secret.metadata.labels,
          annotations: secret.metadata.annotations,
          ownerReferences: secret.metadata.ownerReferences,
        },
        immutable: secret.immutable,
        type: secret.type,
        data: secret.data,
      }),
      { redactions: [key, secret.data["browser-key"]] },
    );
  }
  await waitFor("native access after exact credential restoration", async () => {
    const access = await topology.adminRequest(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/native-admin`,
    );
    return access.status === 200 && access.data.status === "available";
  });
  assert.equal(
    (await delegationSecret(topology)).key === key,
    true,
    "recovery restores the original credential",
  );
  // API lookup recovery precedes kubelet projection and native credential
  // observation. Require fresh native admission, not merely Secret existence.
  await waitFor("fresh native profile admission after Secret restoration", async () => {
    let result;
    try {
      result = await nativeRpc(nativePage, "users.self");
    } catch (error) {
      if (/Gateway users\.self (?:connection failed|timed out)/.test(error.message)) {
        return undefined;
      }
      throw error;
    }
    if (
      !result.response.ok &&
      result.response.error?.details?.authReason === "trusted_proxy_delegation_denied"
    ) {
      return undefined;
    }
    assert.equal(result.response.ok, true, "restored native profile request must succeed");
    assert.deepEqual(result.auth.scopes, ["operator.admin"]);
    assert.equal(Boolean(result.auth.deviceToken), false);
    assert.equal(
      result.response.payload.profile.id,
      profileId,
      "fresh admission preserves the native person",
    );
    return true;
  });

  // The initial chat URL can name a session that has not been persisted yet.
  // Reopen the supported Open Agent UI entry instead of its public chat document.
  const reopened = await nativePage.goto(new URL("/", nativePage.url()).href, {
    waitUntil: "domcontentloaded",
  });
  assert.equal(reopened?.status(), 200, "the restored native document must be served");
  assert.match(reopened.headers()["content-type"] ?? "", /^text\/html\b/i);
  await waitForStockUi(nativePage);
  assert.equal(
    (await nativeProfile(nativePage, "operator.admin")).id,
    profileId,
    "Secret lookup recovery preserves the native person",
  );
  assert.equal((await health()).status, 200, "the same native health request recovers");
}

export async function runNativeAdminScenario(context) {
  const artifacts = await mkdtemp(join(tmpdir(), "openclaw-native-admin-browser-"));
  const media = await nativeMediaDirectory("native-admin");
  context.diagnostic(`native browser review media: ${media}`);
  context.diagnostic(`native admin browser artifacts: ${artifacts}`);
  const nativeDomain = process.env.OCC_TEST_NATIVE_ADMIN_DOMAIN ?? "native.example.test";
  const ingress = await createNativeIngress(context, { artifacts, nativeDomain });
  const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
    publicOrigin: ingress.origin,
    gatewayPassword: true,
    nativeAdmin: { enabled: true, domain: nativeDomain },
    provisionNativeAdmin: true,
    nativeOptions: {
      controlUi: { enabled: true },
    },
    workspaceGateway: true,
    includeApprovedClient: false,
  });
  ingress.setUpstream(topology.controllerUrl);
  await assertTenantApiRouteAccess(topology, { canReadRoutes: true });
  assert.equal(topology.revision.gatewayManagedMode, true);
  await assertActualModelTurn(topology);

  const initialStatus = await nativeAdminStatus(topology);
  assert.equal(initialStatus.status, "available", "creation opt-in enables the first revision");
  assert.equal(initialStatus.activeRevisionId, topology.revision.id);
  assert.equal((await readOceControlState(topology)).configuration.generation, 1);
  const browser = await launchBrowser(context, ingress);
  await assertSharedNativeSessions(context, {
    topology,
    browser,
    ingress,
    status: initialStatus,
    media,
  });

  await saveGatewayManagedMode(topology, false);
  const expectedTarget = await redeployWithNativeAdminAccess(
    topology,
    ingress.origin,
    nativeDomain,
  );
  assert.equal(topology.revision.gatewayManagedMode, false);
  const status = await nativeAdminStatus(topology);
  assert.equal(status.status, "available");
  assert.equal(status.host, expectedTarget.host, "Agent native host must be deterministic");
  assert.equal(status.origin, expectedTarget.origin, "Agent native origin must use HTTPS ingress");
  assert.equal(status.bootstrapUrl, undefined);
  assert.equal(status.url, expectedTarget.origin + "/");
  assert.equal(status.activeRevisionId, topology.revision.id);

  const route = await resource("httproute", topology.gatewayServiceName, topology.gatewayPlacement);
  assert.ok(
    route.spec.rules.some((rule) =>
      rule.matches?.some(
        (match) =>
          match.path?.type === "PathPrefix" &&
          match.path.value ===
            `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/`,
      ),
    ),
    "Compute must route same-Agent native UI suffixes through the private Gateway route",
  );

  const browserContext = await browser.newContext();
  context.after(() => browserContext.close());
  const nativeResponses = [];
  browserContext.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === status.origin) {
      nativeResponses.push({
        url,
        status: response.status(),
        resourceType: response.request().resourceType(),
      });
    }
  });

  const page = await browserContext.newPage();
  await page.goto(new URL(agentDetailPath(topology), ingress.origin).href);
  await login(page, topology.credentials);
  await page.getByRole("heading", { name: topology.agent.name }).waitFor();
  await page
    .getByText("Gateway managed mode restricts administrative changes by default.")
    .waitFor();
  const nativePage = await openNativeAdminConsole(page, status.origin);
  const nativePerson = await nativeProfile(nativePage, "operator.admin");
  const previousDelegationKey = await assertRevisionDelegationBoundaries(context, topology);
  await assertDelegationSecretRecovery(topology, nativePage, nativePerson.id);
  await assertBrowserRouteRecovery(context, topology, nativePage);

  const deepLink = new URL("/settings/advanced", status.origin);
  const deepLinkResponse = await nativePage.goto(deepLink.href);
  assert.ok(deepLinkResponse?.status() < 400, "stock UI deep link must be served");
  await waitForStockUi(nativePage);
  // The Gateway embeds the stock UI's bootstrap configuration in the document it serves,
  // and the UI boots from it. The OCC Agent name must replace the stock "Assistant"; the
  // Gateway cuts a display name to 50 characters.
  const bootstrap = await nativePage.evaluate(() =>
    globalThis.document.documentElement.getAttribute("data-openclaw-bootstrap-config"),
  );
  assert.ok(bootstrap, "the Gateway must serve the stock UI's bootstrap configuration");
  assert.equal(JSON.parse(bootstrap).assistantName, topology.agent.name.slice(0, 50));
  await nativePage.locator(".page-title").getByText("Advanced", { exact: true }).waitFor();
  await nativePage.getByRole("button", { name: "Raw", exact: true }).waitFor();
  await nativePage.screenshot({
    path: join(artifacts, "stock-ui-authorized.png"),
    fullPage: true,
  });
  await assertServiceWorkerRegistrationBlockedByCsp(nativePage);

  const beforeNativeEdit = await readOceControlState(topology);
  const expectedManagedAccent = configAccent(beforeNativeEdit.configuration.values);
  await assertReversibleNativeConfigEdit(nativePage, status.origin);
  assert.deepEqual(
    await readOceControlState(topology),
    beforeNativeEdit,
    "native raw-editor changes must not mutate OCC Configuration or active revision state",
  );

  const nativeSocketFrames = [];
  nativePage.on("websocket", (socket) => {
    if (new URL(socket.url()).origin === status.origin.replace(/^http/, "ws")) {
      socket.on("framereceived", (frame) => nativeSocketFrames.push({ ...frame, socket }));
    }
  });
  const marker = `native-admin-browser-${randomUUID()}`;
  const terminal = await recordNativeChatTurn(
    nativePage,
    marker,
    nativeSocketFrames,
    media,
    "native-admin-chat",
  );
  await assertNativeAttribution(nativePage, terminal, nativePerson.id, marker);
  await nativePage.screenshot({ path: join(media, "stock-ui-chat.png"), fullPage: true });
  await assertNoNativeCredentialLeak(nativePage, [
    topology.gatewayPassword,
    topology.workspaceGateway.apiKey,
    process.env.OPENAI_API_KEY,
  ]);

  const successfulNativeResourceTypes = new Set(
    nativeResponses
      .filter(({ status: responseStatus }) => responseStatus < 400)
      .map(({ resourceType }) => resourceType),
  );
  for (const resourceType of ["document", "script", "stylesheet"]) {
    assert.ok(
      successfulNativeResourceTypes.has(resourceType),
      `stock native UI ${resourceType} must be served from the isolated Agent origin`,
    );
  }

  const siblingHost = status.host.replace(/^agent-/, "agent-deadbeef");
  const siblingPage = await browserContext.newPage();
  context.after(() => siblingPage.close().catch(() => {}));
  const sibling = await siblingPage
    .goto(`${status.origin.replace(status.host, siblingHost)}/`, {
      waitUntil: "domcontentloaded",
    })
    .catch((error) => error);
  if (!(sibling instanceof Error)) {
    await siblingPage.screenshot({
      path: join(media, "wrong-agent-host-denied.png"),
      fullPage: true,
    });
  }
  assert.ok(
    sibling instanceof Error || [401, 403, 404].includes(sibling.status()),
    "another Agent host must not borrow the native admin session",
  );

  // Check the open tab before the existing reload gives it a fresh connection.
  const chatDocument = await nativePage.evaluateHandle(() => globalThis.document);
  const reconnectStart = nativeSocketFrames.length;
  assert.ok(!terminal.socket.isClosed(), "the socket that delivered the reply must still be open");
  await kubectl(
    "delete",
    "pod",
    topology.gatewayPod.metadata.name,
    "--namespace",
    topology.gatewayPlacement,
    "--wait=true",
    "--timeout=120s",
  );
  topology.gatewayPod = await waitForReadyGatewayPod(
    topology,
    topology.revision.id,
    topology.gatewayPod.metadata.uid,
  );
  await assertStockChatReconnected(
    nativePage,
    terminal,
    nativeSocketFrames,
    reconnectStart,
    waitFor,
  );
  const answer = nativePage
    .getByRole("log")
    .locator(".chat-group.assistant .chat-bubble")
    .getByText(marker);
  await answer.waitFor({ state: "visible", timeout: 60_000 });
  assert.ok(
    await chatDocument.evaluate((original) => original === globalThis.document),
    "the original chat document must survive replacement",
  );
  await chatDocument.dispose();
  await nativePage.reload({ waitUntil: "domcontentloaded" });
  await waitForStockUi(nativePage);
  await answer.waitFor({ state: "visible", timeout: 60_000 });
  assert.equal(
    (await nativeProfile(nativePage, "operator.admin")).id,
    nativePerson.id,
    "Gateway Pod replacement with retained storage preserves the native person",
  );
  const driftAccent = await leaveNativeAccentDrift(nativePage, status.origin);
  assert.deepEqual(
    await readOceControlState(topology),
    beforeNativeEdit,
    "native raw-editor drift must not mutate OCC Configuration or active revision state",
  );
  await nativePage.close();
  await assertNativeAdminAudit(topology);
  await assertStopRedeployPreservesWorkspaceFile(topology, {
    expectedManagedAccent,
    forbiddenRuntimeAccent: driftAccent,
  });
  const activeKey = (await delegationSecret(topology)).key;
  assert.equal(
    activeKey === previousDelegationKey,
    false,
    "redeployment rotates the revision credential",
  );
  const active = await boundaryProbe(topology, activeKey);
  assert.equal(active.connected, true);
  assert.ok(active.profileId, "the redeployed revision resolves the native profile");
  await assertDelegationDenied(
    topology,
    previousDelegationKey,
    "the previous revision credential must be rejected by its successor",
  );
  const currentStatus = await nativeAdminStatus(topology);
  assert.equal(currentStatus.status, "available");
  assert.equal(currentStatus.activeRevisionId, topology.revision.id);
  assert.equal(currentStatus.origin, status.origin);
  const currentSessionPage = await browserContext.newPage();
  context.after(() => currentSessionPage.close().catch(() => {}));
  const currentSession = await currentSessionPage.goto(currentStatus.url);
  assert.ok(
    currentSession?.status() < 400,
    "the shared native admin session must reconnect to the current redeployed revision",
  );
  await waitForStockUi(currentSessionPage);
  assert.equal(
    (await nativeProfile(currentSessionPage, "operator.admin")).id,
    nativePerson.id,
    "OCE stop/redeploy preserves the native person across Agent revisions",
  );
  const banner = currentSessionPage.getByRole("status").filter({
    hasText: "edit and save the Agent’s draft Configuration, then select Deploy new version",
  });
  await banner.waitFor();
  assert.equal(
    await banner.getByRole("link", { name: "Learn more", exact: true }).getAttribute("href"),
    "https://docs-enterprise.openclaw.org/reference/agents/gateway-managed-mode/",
  );
  await assertManagedNativeConfigWriteRejected(currentSessionPage, currentStatus.origin, topology);
  await currentSessionPage.close();
  context.diagnostic(
    "Native admin browser proof loaded stock assets, opened a deep link, established a WebSocket, sent a real chat turn, made/reverted a native config edit with managed mode off, restored OCE config and rejected a native config write after managed mode was re-enabled, denied a sibling host, preserved a workspace file across OCE stop/redeploy, wrote human connect/close audit evidence, reconnected to the current redeployed revision, and showed the earlier assistant reply in the automatically reconnected chat before reloading after Gateway Pod replacement.",
  );
}

// Run inventory commands inside the target. The browser runner receives only a
// pass/fail result, never configuration, stored identities or provider data.
async function checkRestoredGateway(topology, pod, selected) {
  await kubectl(
    "exec",
    pod.metadata.name,
    "-n",
    topology.gatewayPlacement,
    "--",
    "node",
    "-e",
    `const {spawnSync}=require('node:child_process');
  const fs=require('node:fs');
  const {createHash}=require('node:crypto');
  function read(args){
    const r=spawnSync(process.execPath,['/app/openclaw.mjs',...args,'--json'],{encoding:'utf8',timeout:60000});
    if(r.status!==0)throw new Error('OpenClaw inventory failed: '+args[0]);
    try{return JSON.parse(r.stdout)}catch{throw new Error('Invalid inventory result')}
  }
  for(const scope of [[],['--agent','main']]){
    if(read(['models','auth','list',...scope]).profiles.length!==0)throw new Error('unexpected model sign-in');
  }
  const auth=read(['models','status','--agent','main']).auth;
  if(auth.oauth.profiles.length || auth.providersWithOAuth.length || auth.unusableProfiles.length){
    throw new Error('unexpected stored OAuth or token profile');
  }
  const [expected]=auth.providers;
  if(auth.providers.length!==1 || expected.provider!=='openai' || expected.effective.kind!=='env' ||
     expected.profiles.count!==0 || expected.syntheticAuth || !expected.env?.source?.endsWith('OPENAI_API_KEY')){
    throw new Error('unexpected provider credential source');
  }
  // The CLI masks models.json values, including references. Audit the persisted
  // catalog and config independently of which credential wins at runtime.
  const audit=read(['secrets','audit']);
  if(audit.status!=='clean' || audit.findings.length!==0){
    throw new Error('stored credential residue after Gateway start');
  }
  if(read(['secrets','store','list']).length!==0||Object.keys(read(['channels','list']).chat).length!==0)throw new Error('restored secret or channel');
  const path='/home/node/.openclaw/workspace/';
  if(fs.existsSync(path+'not-selected.txt')||createHash('sha256').update(fs.readFileSync(path+'USER.md')).digest('hex')!==process.argv[1])throw new Error('workspace selection changed');
  `,
    selected,
  );
}

export async function runRestoreScenario(context) {
  const root =
    process.env.OPENCLAW_CI_RESTORE_BROWSER_EVIDENCE_DIR ||
    process.env.OPENCLAW_CI_NATIVE_BROWSER_EVIDENCE_DIR;
  // Stage outside the upload tree. Promote only checked media, never the ingress TLS files.
  const artifacts = await mkdtemp(
    join(root ? dirname(resolve(root)) : tmpdir(), "openclaw-restore-"),
  );
  try {
    const media = await mkdtemp(join(artifacts, "native-restore-"));
    await runPrivateRestoreScenario(context, artifacts, media, Boolean(root));
    if (root) {
      await mkdir(root, { recursive: true });
      await rename(media, join(root, basename(media)));
    }
  } finally {
    await rm(artifacts, { recursive: true, force: true });
  }
}

async function runPrivateRestoreScenario(context, artifacts, media, record) {
  const nativeDomain = process.env.OCC_TEST_NATIVE_ADMIN_DOMAIN ?? "native.example.test";
  const ingress = await createNativeIngress(context, { artifacts, nativeDomain });
  let restored;
  let fixture;
  const topology = await arrangeProductionTopology(context, "embedded", undefined, {
    publicOrigin: ingress.origin,
    gatewayPassword: true,
    nativeAdmin: { enabled: true, domain: nativeDomain },
    nativeOptions: { controlUi: { enabled: true } },
    workspaceGateway: true,
    includeApprovedClient: false,
    controlPlaneAuditEnabled: true,
    worker: { maxAttempts: 4, convergenceTimeoutMs: 300_000 },
    restoreFixture: async (options) => {
      fixture = options;
      restored = await restoreBeforeGateway(options);
    },
  });
  assert.ok(restored);
  assert.equal(topology.revision.id, fixture.revisionId);
  const first = await topology.request(
    "GET",
    "/namespaces/" +
      topology.namespaceId +
      "/agents/" +
      topology.agent.id +
      "/deployments/" +
      fixture.revisionId,
  );
  assert.equal(first.status, 200);
  assert.equal(first.data.deploymentId, fixture.revisionId);
  assert.equal(first.data.status, "succeeded");
  await checkRestoredGateway(topology, topology.gatewayPod, restored.selected);
  context.diagnostic(
    "Restored synthetic archive " + restored.archive + " with " + restored.version,
  );
  ingress.setUpstream(topology.controllerUrl);
  const status = await nativeAdminStatus(topology);
  assert.equal(status.status, "available");
  const browser = await launchBrowser(context, ingress);
  const page = await browser.newPage();
  await page.goto(new URL(agentDetailPath(topology), ingress.origin).href);
  await login(page, topology.credentials);
  await page.getByRole("heading", { name: topology.agent.name }).waitFor();
  const chat = await openNativeAdminConsole(page, status.origin);
  const frames = [];
  chat.on("websocket", (socket) =>
    socket.on("framereceived", (frame) => frames.push({ ...frame, socket })),
  );
  const previous = restored.sessions[0];
  const marker = "restore-reply-" + randomUUID();
  const protectedValues = [
    topology.gatewayPassword,
    topology.workspaceGateway.apiKey,
    topology.protectedModelCredential(),
    process.env.OPENAI_API_KEY,
  ];
  await assertNoNativeCredentialLeak(chat, protectedValues);
  await recordNativeChatTurn(chat, marker, frames, media, "restored-session", {
    existing: previous,
    record,
  });
  const transcript = chat.getByRole("log");
  await transcript.getByText(marker, { exact: true }).waitFor({ timeout: 60000 });
  await assertNoNativeCredentialLeak(chat, protectedValues);
  await chat.screenshot({ path: join(media, "restored-session.png"), fullPage: true });
  await assertNoNativeCredentialLeak(chat, protectedValues);
  if (record) {
    for (const extension of ["webm", "png"]) {
      const artifact = await stat(join(media, "restored-session." + extension));
      assert.ok(artifact.isFile() && artifact.size > 0, "missing restore browser " + extension);
    }
  }
  const old = topology.gatewayPod.metadata;
  await kubectl(
    "delete",
    "pod",
    old.name,
    "-n",
    topology.gatewayPlacement,
    "--wait=true",
    "--timeout=120s",
  );
  const replacement = await waitForReadyGatewayPod(topology, topology.revision.id, old.uid);
  assert.notEqual(replacement.metadata.uid, old.uid);
  await checkRestoredGateway(topology, replacement, restored.selected);
  await chat.reload({ waitUntil: "domcontentloaded" });
  await waitForStockUi(chat);
  for (const text of [previous.message, marker]) {
    await transcript.getByText(text, { exact: true }).waitFor({ timeout: 60000 });
  }
  for (const { key, message } of restored.sessions) {
    const { response } = await nativeRpc(chat, "chat.history", { sessionKey: key, limit: 100 });
    assert.equal(response.ok, true);
    assert.ok(
      response.payload.messages.some((item) => JSON.stringify(item.content).includes(message)),
    );
    if (key === previous.key) {
      assert.ok(
        response.payload.messages.some(
          (item) => item.role === "assistant" && JSON.stringify(item.content).includes(marker),
        ),
      );
    }
  }
  await assertNoNativeCredentialLeak(chat, protectedValues);
  await chat.close();
  const options = {
    ...fixture,
    adminRequest: topology.adminRequest,
    request: topology.request,
    namespaceId: topology.namespaceId,
  };
  await checkLostCompletion(options, topology, restored);
  await deleteRestoredAgent(options);
  await checkRestoreRecovery(options);
  await checkRefusedRestores(options, topology);
  context.diagnostic(
    "The guarded revision retained the restored chat and real reply across Pod replacement. Separate startup recovery and refusal cases passed.",
  );
}

// Sharing is independently useful on the supported embedded topology. Keep the
// dedicated lifecycle case above separate so neither qualification replaces it.
export async function runSharedNativeScenario(context) {
  const artifacts = await mkdtemp(join(tmpdir(), "openclaw-native-sharing-"));
  const media = await nativeMediaDirectory("native-sharing");
  context.diagnostic(`native browser review media: ${media}`);
  context.diagnostic(`native sharing artifacts: ${artifacts}`);
  const nativeDomain = process.env.OCC_TEST_NATIVE_ADMIN_DOMAIN ?? "native.example.test";
  const ingress = await createNativeIngress(context, { artifacts, nativeDomain });
  const topology = await arrangeProductionTopology(context, "embedded", undefined, {
    publicOrigin: ingress.origin,
    gatewayPassword: true,
    nativeAdmin: { enabled: true, domain: nativeDomain },
    nativeOptions: { controlUi: { enabled: true } },
    workspaceGateway: true,
    includeApprovedClient: false,
  });
  ingress.setUpstream(topology.controllerUrl);
  const unadmittedTarget = expectedNativeAdminTarget(topology, ingress.origin, nativeDomain);
  assert.match(unadmittedTarget.host, hostSuffixPattern(nativeDomain));
  assert.notEqual(
    (await nativeAdminStatus(topology)).status,
    "available",
    "without opt-in the runtime must admit the exact origin and device policy before access",
  );
  await redeployWithNativeAdminAccess(topology, ingress.origin, nativeDomain);
  const status = await nativeAdminStatus(topology);
  assert.equal(status.status, "available");
  const browser = await launchBrowser(context, ingress);
  await assertSharedNativeSessions(context, { topology, browser, ingress, status, media });
}

async function assertChatAdministrationDenied(
  nativePage,
  spoofedSubject = "oce:v1:" + "a".repeat(64),
) {
  const denied = await nativePage.evaluate(async (spoofedSubject) => {
    const http = await fetch("/tools/invoke", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openclaw-scopes": "operator.admin",
        "x-occ-identity": spoofedSubject,
        "x-occ-browser-key": "b".repeat(64),
      },
      body: JSON.stringify({ tool: "sessions_list", args: {} }),
    });
    return { http: http.status, body: await http.text() };
  }, spoofedSubject);
  assert.equal(denied.http, 403);
  assert.match(denied.body, /missing scope/);
  // Even a direct write must fail at the scope check. A stale hash protects the
  // disposable Agent's settings if the Gateway ever lets the request through.
  for (const [method, params] of [
    ["config.get", {}],
    ["config.set", { raw: "{}", baseHash: "0".repeat(64) }],
  ]) {
    const { auth, response } = await nativeRpc(nativePage, method, params);
    assert.deepEqual(auth.scopes, ["operator.sessions.write"]);
    assert.equal(response.ok, false);
    assert.match(response.error.message, /missing scope/);
  }
}

// Agent ownership does not grant Installation administration. Use the real
// administrator's Console to share with a person enrolled through OIDC.
async function shareOidcChat(browser, topology, detailUrl, policyPath, agentId, principalId) {
  const page = await browser.newPage();
  try {
    await page.goto(detailUrl);
    await login(page, topology.credentials);
    await page.getByRole("tab", { name: "Access", exact: true }).click();
    const panel = page.getByRole("region", { name: "Share Agent", exact: true });
    await panel.getByLabel("Existing person’s Principal ID").fill(principalId);
    assert.equal(await panel.getByLabel("Access level").inputValue(), "interact");
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `${policyPath}/access-bindings` &&
        response.request().postDataJSON().resourceId === agentId,
    );
    await panel.getByRole("button", { name: "Share Agent", exact: true }).click();
    const result = await saved;
    assert.equal(result.status(), 201);
    const { data } = await result.json();
    assert.equal(data.subjectId, principalId);
    await panel.getByText("Agent access is shared.", { exact: false }).waitFor();
    return data;
  } finally {
    await page.close();
  }
}

/** The QA matrix reuses the native browser harness with a real, prepared OIDC provider. */
export async function runOidcAgentChatScenario(context, { reportOutcomes = false } = {}) {
  async function outcome(name, verify) {
    // The matrix alias must redact any failure in its existing report stage
    // before Node sees it. Keep its verification in that stage.
    if (!reportOutcomes) {
      return verify();
    }
    let work;
    await context.test(name, () => {
      work = verify();
      return work;
    });
    // A failed Node subtest can finish reporting without rejecting its parent.
    // Drain the actual work and stop dependent actions on the original failure.
    assert.ok(work, `Missing OIDC outcome: ${name}`);
    const result = await work;
    context.signal.throwIfAborted();
    return result;
  }

  const issuer = process.env.OCC_TEST_KEYCLOAK_ISSUER;
  const secrets = JSON.parse(await readFile(process.env.OCC_TEST_KEYCLOAK_SECRETS_FILE, "utf8"));
  const caCert = await readFile(process.env.OCC_TEST_KEYCLOAK_CA_CERT, "utf8");
  const artifacts = await mkdtemp(join(tmpdir(), "openclaw-oidc-agent-chat-"));
  const media = await nativeMediaDirectory("oidc-agent-chat");
  context.diagnostic(`native browser review media: ${media}`);
  context.diagnostic(`OIDC Agent chat artifacts: ${artifacts}`);
  const nativeDomain = process.env.OCC_TEST_NATIVE_ADMIN_DOMAIN ?? "native.example.test";
  const ingress = await createNativeIngress(context, { artifacts, nativeDomain });

  // A disposable client admits this run's exact Console callback without changing
  // the separately prepared sign-in fixture or weakening redirect validation.
  const [preparedClient] = keycloakRealmRows(
    await keycloakRealmAdmin(
      issuer,
      secrets.admin,
      "GET",
      `/clients?clientId=${encodeURIComponent(secrets.clientId)}`,
    ),
  );
  assert.ok(preparedClient);
  const clientId = `oce-native-${randomUUID()}`;
  const clientSecret = randomUUID() + randomUUID();
  const { id: _preparedId, ...clientSettings } = preparedClient;
  assert.ok(
    clientSettings.protocolMappers === undefined ||
      clientSettings.protocolMappers === null ||
      Array.isArray(clientSettings.protocolMappers),
    "invalid Keycloak client protocol mappers",
  );
  await keycloakRealmAdmin(issuer, secrets.admin, "POST", "/clients", {
    ...clientSettings,
    clientId,
    secret: clientSecret,
    redirectUris: [ingress.origin + "/api/auth/providers/oidc/callback"],
    protocolMappers: [
      ...(clientSettings.protocolMappers ?? []),
      {
        name: "OCE admission groups",
        protocol: "openid-connect",
        protocolMapper: "oidc-group-membership-mapper",
        consentRequired: false,
        config: {
          "claim.name": "groups",
          "full.path": "false",
          "id.token.claim": "true",
          "access.token.claim": "false",
          "userinfo.token.claim": "false",
        },
      },
    ],
  });
  const [client] = keycloakRealmRows(
    await keycloakRealmAdmin(issuer, secrets.admin, "GET", `/clients?clientId=${clientId}`),
  );
  assert.ok(client);
  context.after(() => keycloakRealmAdmin(issuer, secrets.admin, "DELETE", `/clients/${client.id}`));
  const groupName = `oce-members-${randomUUID()}`;
  await keycloakRealmAdmin(issuer, secrets.admin, "POST", "/groups", { name: groupName });
  const groups = keycloakRealmRows(
    await keycloakRealmAdmin(issuer, secrets.admin, "GET", `/groups?search=${groupName}`),
  );
  const group = groups.find((entry) => entry.name === groupName);
  assert.ok(group);
  context.after(() => keycloakRealmAdmin(issuer, secrets.admin, "DELETE", `/groups/${group.id}`));
  for (const subject of [
    "6f1c1e9a-3d4b-4c55-9a2e-0a11ce000001",
    "6f1c1e9a-3d4b-4c55-9a2e-0ca201000002",
  ]) {
    await keycloakRealmAdmin(issuer, secrets.admin, "PUT", `/users/${subject}/groups/${group.id}`);
  }
  const topology = await arrangeProductionTopology(context, "embedded", undefined, {
    publicOrigin: ingress.origin,
    defaultUser: true,
    nativeAdmin: { enabled: true, domain: nativeDomain },
    nativeOptions: { controlUi: { enabled: true } },
    workspaceGateway: true,
    includeApprovedClient: false,
    oidc: {
      issuer,
      enrollment: {
        admission: { groupsClaim: "groups", anyOf: [groupName] },
        createAccount: { enabled: true, role: null },
      },
      clientId,
      clientSecret,
      caCert,
      container: process.env.OCC_TEST_KEYCLOAK_CONTAINER,
      statePath: process.env.OCC_TEST_KEYCLOAK_STATE ?? process.env.OPENCLAW_ENTERPRISE_CI_STATE,
    },
  });
  ingress.setUpstream(topology.controllerUrl);
  const issuerHost = new URL(issuer).hostname;
  const providerCertificate = await tlsPeerCertificate({
    host: "127.0.0.1",
    port: keycloakHostPort,
    servername: issuerHost,
    ca: caCert,
  });
  const providerSpki = createHash("sha256")
    .update(
      new X509Certificate(providerCertificate).publicKey.export({ type: "spki", format: "der" }),
    )
    .digest("base64");
  ingress.browserArgs[0] += `,${keycloakBrowserRoute(issuerHost)}`;
  ingress.browserArgs[1] += `,${providerSpki}`;
  const browser = await launchBrowser(context, ingress);
  const namespacePath = `/namespaces/${topology.agent.namespaceId}`;
  const policyPath = `${namespacePath}/iam`;
  const role = async (name, permissions) => {
    const result = await topology.adminRequest("POST", `${policyPath}/roles`, {
      name,
      permissions,
    });
    assert.equal(result.status, 201, JSON.stringify(result.error));
    return result.data.id;
  };
  const bind = async (account, roleId, resourceKind, resourceId) => {
    const result = await topology.adminRequest("POST", `${policyPath}/access-bindings`, {
      subjectKind: "identity",
      subjectId: account.principalId,
      roleId,
      resourceKind,
      resourceId,
    });
    assert.equal(result.status, 201, JSON.stringify(result.error));
    return result.data;
  };
  const signIn = async (username, password = secrets.users[username].password) => {
    const browserContext = await browser.newContext();
    context.after(() => browserContext.close());
    const page = await browserContext.newPage();
    await page.goto(ingress.origin + "/console/");
    await page.getByRole("button", { name: "Continue with Keycloak" }).click();
    await page.waitForURL((url) => url.origin === new URL(issuer).origin);
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(password);
    const adopted = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/auth/providers/oidc/result",
    );
    await page.locator("#kc-login").click();
    assert.equal((await adopted).status(), 200);
    await page.waitForURL(
      (url) => url.origin === ingress.origin && url.pathname.startsWith("/console/"),
    );
    return page;
  };
  const requestFor = (page) => (method, path, body) =>
    page.evaluate(
      async ({ method, path, body }) => {
        const response = await fetch(path, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        });
        return {
          status: response.status,
          ...(response.status === 204 ? {} : await response.json()),
        };
      },
      { method, path, body },
    );
  // Real OIDC first login creates both accounts and applies the configured
  // Default user Group. No account creation or attachment API seeds these identities.
  const readAccount = async (userId) => {
    const response = await topology.adminRequest("GET", `/api/auth/accounts/${userId}`);
    assert.equal(response.status, 200, JSON.stringify(response.error));
    assert.equal(response.data.userId, userId);
    return response.data;
  };
  const { ownerPage, ownerRequest, alice, carol } = await outcome(
    "OIDC enrolls and recognizes returning Console users",
    async () => {
      const ownerPage = await signIn("alice");
      const ownerRequest = requestFor(ownerPage);
      const aliceSession = (await ownerRequest("GET", "/api/auth/session")).data;
      const alice = await readAccount(aliceSession.user.id);
      const firstOperatorPage = await signIn("carol");
      const carolSession = (await requestFor(firstOperatorPage)("GET", "/api/auth/session")).data;
      const carol = await readAccount(carolSession.user.id);
      const returningOwnerPage = await signIn("alice");
      assert.equal(
        (await requestFor(returningOwnerPage)("GET", "/api/auth/session")).data.user.id,
        alice.userId,
      );
      return { ownerPage, ownerRequest, alice, carol };
    },
  );

  const modelRef = topology.secretApi.model.ref;
  const modelRole = await role("Use selected model", [
    { action: "operate", resourceKind: modelRef.kind },
  ]);
  await bind(alice, modelRole, modelRef.kind, modelRef.id);

  assert.equal((await ownerRequest("GET", "/installation")).status, 403);
  const capabilities = await ownerRequest("GET", `${namespacePath}/agent-capabilities`);
  assert.equal(capabilities.status, 200);
  assert.equal(capabilities.data.capabilities.nativeAdmin, true);

  // The saved embedded draft has no Agent-specific origins or app-server transport.
  // Drop the fixture's Gateway password reference: ordinary create derives the new
  // Agent's browser profile, with its own model binding.
  const values = structuredClone(topology.secretApi.configuration.values);
  delete values.gateway.auth.password;
  const configuration = await ownerRequest("POST", `${namespacePath}/configurations`, {
    kind: "agent",
    values,
  });
  assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
  const created = await ownerRequest("POST", `${namespacePath}/agents`, {
    name: `oidc-owned-${randomUUID()}`,
    executionMode: "embedded",
    configurationId: configuration.data.id,
    harnessAuth: topology.agent.harnessAuth,
    credentialSources: topology.agent.credentialSources,
    nativeAdmin: true,
    expectedConfigurationGeneration: configuration.data.generation,
  });
  assert.equal(created.status, 201, JSON.stringify(created.error));
  const agentPath = `${namespacePath}/agents/${created.data.id}`;
  const deployed = await ownerRequest("POST", agentPath + "/deploy", { development: true });
  assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  assert.equal(deployed.data.gatewayManagedMode, true);
  let activeRevision = deployed.data;
  await waitFor("the OIDC owner's first Agent revision", async () => {
    const observed = await ownerRequest("GET", agentPath);
    assert.equal(observed.status, 200);
    return observed.data.activeRevisionId === deployed.data.id;
  });
  const ownerStatus = await ownerRequest("GET", agentPath + "/native-admin");
  assert.equal(ownerStatus.status, 200);
  assert.equal(ownerStatus.data.status, "available");
  assert.equal(ownerStatus.data.mode, "admin");

  const ownerFrames = [];
  ownerPage.context().on("page", (page) =>
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).origin === ownerStatus.data.origin.replace(/^http/, "ws")) {
        socket.on("framereceived", (frame) => ownerFrames.push({ ...frame, socket, page }));
      }
    }),
  );
  const detailUrl = new URL(
    agentDetailPath({ agent: created.data, revision: deployed.data }),
    ingress.origin,
  ).href;
  await ownerPage.goto(detailUrl);
  const ownerNativePage = await openNativeAdminConsole(ownerPage, ownerStatus.data.origin);
  const ownerProfile = await nativeProfile(ownerNativePage, "operator.admin");
  // A previously saved credit preference must not consent to the new organization address.
  await prepareExistingCreditPreference(ownerNativePage, true);
  const ownerMarker = `oidc-owner-${randomUUID()}`;
  const ownerReply = await recordNativeChatTurn(
    ownerNativePage,
    ownerMarker,
    ownerFrames,
    media,
    "oidc-owner-chat",
  );
  await assertNativeAttribution(ownerNativePage, ownerReply, ownerProfile.id, ownerMarker);
  await ownerNativePage.screenshot({ path: join(media, "oidc-owner-chat.png"), fullPage: true });

  async function linkNativeProfile() {
    // Keep Alice and Carol's real first-login enrollment above. A separate owned
    // account proves explicit password/OIDC linking without pre-seeding either person.
    const linkedUsername = `native-linked-${randomUUID()}`;
    const linkedPassword = randomUUID() + randomUUID();
    const linkedEmail = `${linkedUsername}@example.test`;
    await keycloakRealmAdmin(issuer, secrets.admin, "POST", "/users", {
      username: linkedUsername,
      email: linkedEmail,
      emailVerified: true,
      enabled: true,
      firstName: "Linked",
      lastName: "Person",
      credentials: [{ type: "password", value: linkedPassword, temporary: false }],
    });
    const [linkedUser] = keycloakRealmRows(
      await keycloakRealmAdmin(
        issuer,
        secrets.admin,
        "GET",
        `/users?exact=true&username=${linkedUsername}`,
      ),
    );
    assert.ok(linkedUser);
    context.after(() =>
      keycloakRealmAdmin(issuer, secrets.admin, "DELETE", `/users/${linkedUser.id}`),
    );
    await keycloakRealmAdmin(
      issuer,
      secrets.admin,
      "PUT",
      `/users/${linkedUser.id}/groups/${group.id}`,
    );
    const linkedAccount = await topology.adminRequest("POST", "/api/auth/accounts", {
      email: linkedEmail,
      password: linkedPassword,
    });
    assert.equal(linkedAccount.status, 201, JSON.stringify(linkedAccount.error));
    const linkedState = await readAccount(linkedAccount.data.id);
    const linked = await topology.adminRequest(
      "POST",
      `/api/auth/accounts/${linkedState.userId}/providers/oidc`,
      { subject: linkedUser.id, expectedVersion: linkedState.version },
    );
    assert.equal(linked.status, 200, JSON.stringify(linked.error));
    const linkedRole = await role("Linked native administrator", [
      { action: "read", resourceKind: "agent" },
      { action: "administer", resourceKind: "agent" },
    ]);
    const adminBinding = await bind(linkedState, linkedRole, "agent", created.data.id);
    const passwordContext = await browser.newContext();
    context.after(() => passwordContext.close());
    const passwordPage = await passwordContext.newPage();
    await passwordPage.goto(detailUrl);
    await login(passwordPage, { email: linkedEmail, password: linkedPassword });
    await passwordPage.getByRole("heading", { name: created.data.name, exact: true }).waitFor();
    const passwordNativePage = await openNativeAdminConsole(passwordPage, ownerStatus.data.origin);
    const passwordProfile = await nativeProfile(passwordNativePage, "operator.admin");
    const linkedPage = await signIn(linkedUsername, linkedPassword);
    assert.equal(
      (await requestFor(linkedPage)("GET", "/api/auth/session")).data.user.id,
      linkedState.userId,
    );
    await linkedPage.goto(detailUrl);
    const linkedNativePage = await openNativeAdminConsole(linkedPage, ownerStatus.data.origin);
    assert.equal(
      (await nativeProfile(linkedNativePage, "operator.admin")).id,
      passwordProfile.id,
      "password and OIDC methods attached to the same OCE account share one native person",
    );
    assert.notEqual(passwordProfile.id, ownerProfile.id);
    await passwordNativePage.close();
    await linkedNativePage.close();
    return { linkedPage, linkedState, adminBinding };
  }
  const { linkedPage, linkedState, adminBinding } = await outcome(
    "Linked password and OIDC sign-ins share one native profile",
    linkNativeProfile,
  );

  // Reuse the linked person's OIDC session after removing native administration.
  // Read makes the Agent visible, so a missing chat grant must produce 403, not 404.
  const removed = await topology.adminRequest(
    "DELETE",
    `${policyPath}/access-bindings/${adminBinding.id}`,
  );
  assert.equal(removed.status, 204);
  const operationsRole = await role("OIDC Agent operator", [
    { action: "read", resourceKind: "agent" },
    { action: "operate", resourceKind: "agent" },
  ]);
  await bind(linkedState, operationsRole, "agent", created.data.id);
  const operateOnly = requestFor(linkedPage);

  const operatorBinding = await shareOidcChat(
    browser,
    topology,
    detailUrl,
    policyPath,
    created.data.id,
    carol.principalId,
  );
  const operatorPage = await signIn("carol");
  const operatorRequest = requestFor(operatorPage);
  assert.equal((await operatorRequest("GET", "/api/auth/session")).data.user.id, carol.userId);
  assert.equal(
    (await operatorRequest("GET", `${namespacePath}/agents/${topology.agent.id}`)).status,
    403,
  );
  assert.equal(
    (await operatorRequest("GET", `${namespacePath}/configurations/${configuration.data.id}`))
      .status,
    403,
  );
  const status = await operatorRequest("GET", agentPath + "/native-admin");
  assert.equal(status.status, 200);
  assert.equal(status.data.mode, "chat");
  // Check the control plane directly. Hiding an operation in the Console would
  // not prevent a recipient from sending the same request.
  for (const [method, path, body] of [
    ["PATCH", agentPath, { configurationId: configuration.data.id }],
    ["PATCH", `${namespacePath}/configurations/${configuration.data.id}`, { values: {} }],
    ["POST", `${agentPath}/stop`],
    ["PUT", `${agentPath}/workspace/files/AGENTS.md`, { content: "Forbidden write" }],
    [
      "POST",
      `${agentPath}/automations`,
      {
        name: "Forbidden automation",
        enabled: false,
        schedule: { kind: "every", everyMs: 60_000 },
        prompt: "Check for updates.",
      },
    ],
  ]) {
    const refused = await operatorRequest(method, path, body);
    assert.equal(refused.status, 403, `${method} ${path} must be denied for a chat recipient`);
  }
  const frames = [];
  const sentFrames = [];
  operatorPage.context().on("page", (page) =>
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).origin === status.data.origin.replace(/^http/, "ws")) {
        socket.on("framereceived", (frame) => frames.push({ ...frame, socket, page }));
        socket.on("framesent", (frame) => sentFrames.push({ ...frame, socket, page }));
      }
    }),
  );
  await outcome("A shared OIDC operator creates and removes a paused automation", async () => {
    // This outcome needs its own temporary operate grant. Remove it before any chat proof.
    const automationBinding = await bind(carol, operationsRole, "agent", created.data.id);
    await operatorPage.goto(detailUrl);
    assert.equal(
      (await operatorRequest("GET", `${namespacePath}/agents/${topology.agent.id}/automations`))
        .status,
      403,
    );
    const automationName = `Shift handoff ${randomUUID()}`;
    await operatorPage.getByRole("tab", { name: "Automations", exact: true }).click();
    await operatorPage.getByRole("button", { name: "New automation" }).click();
    const form = operatorPage.getByRole("dialog", { name: "New automation" });
    await form.getByLabel("Name", { exact: true }).fill(automationName);
    await form
      .getByLabel("Prompt", { exact: true })
      .fill("Summarize open work for the next shift.");
    await form.getByLabel("Enabled", { exact: true }).uncheck();
    const savedResponse = operatorPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `${agentPath}/automations`,
    );
    await form.getByRole("button", { name: "Create automation" }).click();
    const saved = await savedResponse;
    assert.equal(saved.status(), 201);
    const { data: job } = await saved.json();
    assert.equal(job.enabled, false);
    await operatorPage.getByRole("button", { name: `Edit ${automationName}` }).waitFor();
    const nativeAutomations = await ownerNativePage.context().newPage();
    try {
      await nativeAutomations.goto(new URL("/cron", ownerStatus.data.origin).href);
      // The stock UI mounts paused jobs only when their group is expanded.
      const paused = nativeAutomations.getByRole("group", { name: "Paused", exact: true });
      const toggle = paused.getByRole("button", { name: "Paused", exact: true });
      if ((await toggle.getAttribute("aria-expanded")) === "false") {
        await toggle.click();
      }
      await paused
        .locator(`a[href$="?job=${encodeURIComponent(job.id)}"]`)
        .getByText(automationName, { exact: true })
        .waitFor();
      const { response: nativeJob } = await nativeRpc(nativeAutomations, "cron.get", {
        id: job.id,
      });
      assert.equal(nativeJob.ok, true, JSON.stringify(nativeJob.error));
      assert.equal(nativeJob.payload.name, automationName);
      assert.equal(nativeJob.payload.enabled, false);
    } finally {
      await nativeAutomations.close();
    }
    await operatorPage.getByRole("button", { name: `Delete ${automationName}` }).click();
    const removedResponse = operatorPage.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname === `${agentPath}/automations/${job.id}`,
    );
    await operatorPage
      .getByRole("dialog", { name: "Delete automation" })
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    assert.equal((await removedResponse).status(), 204);
    await operatorPage.getByText("Automation deleted.", { exact: true }).waitFor();
    const revoked = await topology.adminRequest(
      "DELETE",
      `${policyPath}/access-bindings/${automationBinding.id}`,
    );
    assert.equal(revoked.status, 204);
    assert.equal((await operatorRequest("GET", `${agentPath}/automations`)).status, 403);
    context.diagnostic("An OCC Console automation was visible in the native Control UI.");
  });

  await operatorPage.goto(detailUrl);
  const nativePage = await openNativeAdminConsole(operatorPage, status.data.origin, "chat");
  const operatorProfile = await nativeProfile(nativePage, "operator.sessions.write");
  assert.notEqual(operatorProfile.id, ownerProfile.id, "OIDC users have separate native people");
  await prepareExistingCreditPreference(nativePage, false);
  const { initialMarker, initialReply } = await outcome(
    "A shared OIDC operator stops and resumes native chat",
    async () => {
      const initialMarker = `oidc-chat-${randomUUID()}`;
      let initialReply;
      try {
        initialReply = await recordNativeChatTurn(
          nativePage,
          initialMarker,
          frames,
          media,
          "oidc-operator-chat",
        );
      } catch (error) {
        await nativePage.screenshot({ path: join(media, "oidc-chat-failure.png"), fullPage: true });
        throw error;
      }
      await assertNativeAttribution(nativePage, initialReply, operatorProfile.id, initialMarker);
      const lifecycle = await assertChatStreamStopAndResume({
        page: nativePage,
        initialReply,
        initialMarker,
        receivedFrames: frames,
        sentFrames,
        waitFor,
      });
      context.diagnostic(
        `OIDC chat: ${lifecycle.deltaCount} incremental model frames, exact-run Stop acknowledged and aborted, same persisted session reconnected and completed another real reply.`,
      );
      assert.equal(
        (await nativeProfile(nativePage, "operator.sessions.write")).id,
        operatorProfile.id,
        "persisted-session reconnect keeps the OIDC operator's native profile",
      );
      return { initialMarker, initialReply };
    },
  );

  const ownerSubject =
    "oce:v1:" +
    createHash("sha256")
      .update(JSON.stringify([topology.installation.id, alice.principalId]))
      .digest("hex");
  await assertChatAdministrationDenied(nativePage, ownerSubject);
  const siblingTarget = expectedNativeAdminTarget(topology, ingress.origin, nativeDomain);
  const probe = await operatorPage.context().newPage();
  assert.equal((await probe.goto(siblingTarget.origin + "/healthz")).status(), 403);
  await probe.close();

  await outcome(
    "Gateway replacement preserves both OIDC profiles and message attribution",
    async () => {
      // Enable import on an existing Agent with two profiles, persisted chat, and
      // both prior consent values. A normal deployment must retain that storage.
      const configurationPath = `${namespacePath}/configurations/${configuration.data.id}`;
      const current = await ownerRequest("GET", configurationPath);
      assert.equal(current.status, 200, JSON.stringify(current.error));
      const values = current.data.values;
      values.gateway.auth.trustedProxy.gitCoauthor = {
        nameHeader: "x-occ-git-coauthor-name",
        emailHeader: "x-occ-git-coauthor-email",
        emailVerifiedHeader: "x-occ-git-coauthor-email-verified",
      };
      const saved = await ownerRequest("PATCH", configurationPath, {
        values,
        expectedGeneration: current.data.generation,
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.error));
      const replacement = await ownerRequest("POST", agentPath + "/deploy", { development: true });
      assert.equal(replacement.status, 202, JSON.stringify(replacement.error));
      assert.equal(replacement.data.gatewayManagedMode, true);
      activeRevision = replacement.data;
      const ownedTopology = { ...topology, agent: created.data };
      const pod = await waitForReadyGatewayPod(ownedTopology, activeRevision.id);
      await waitFor("the managed replacement's browser route", async () => {
        const status = await ownerRequest("GET", agentPath + "/native-admin");
        return (
          status.data?.activeRevisionId === activeRevision.id && status.data?.status === "available"
        );
      });
      for (const [page, profile, scope, reply, marker, name, email] of [
        [
          ownerNativePage,
          ownerProfile,
          "operator.admin",
          ownerReply,
          ownerMarker,
          "Alice Test",
          "alice@example.test",
        ],
        [
          nativePage,
          operatorProfile,
          "operator.sessions.write",
          initialReply,
          initialMarker,
          "Carol Test",
          "carol@example.test",
        ],
      ]) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await waitForStockUi(page);
        const currentProfile = await nativeProfile(page, scope);
        assert.equal(currentProfile.id, profile.id, "the revision preserves each OIDC profile");
        assert.equal(currentProfile.displayName, name);
        assert.equal(currentProfile.ssoEmail, email);
        assert.deepEqual(currentProfile.emails, []);
        await assertNativeAttribution(page, reply, profile.id, marker);
        await assertOrganizationCredit(page, name, email);
        const previousUrl = page.url();
        await openNativeProfileSettings(page, { name, email, creditEnabled: false });
        await page.goto(previousUrl, { waitUntil: "domcontentloaded" });
        await waitForStockUi(page);
      }

      // A native administrator still cannot change the live mapping of a managed Gateway.
      const { response: snapshot } = await nativeRpc(ownerNativePage, "config.get");
      assert.equal(snapshot.ok, true, JSON.stringify(snapshot.error));
      const { response: change } = await nativeRpc(ownerNativePage, "config.patch", {
        baseHash: snapshot.payload.hash,
        raw: JSON.stringify({ gateway: { auth: { trustedProxy: { gitCoauthor: null } } } }),
      });
      assert.equal(change.ok, false);
      assert.match(change.error?.message ?? "", /Config is externally managed/);
      await assertOrganizationCredit(ownerNativePage, "Alice Test", "alice@example.test");

      const ownerChatUrl = ownerNativePage.url();
      const ownerDetails = { name: "Alice Test", email: "alice@example.test" };
      const ownerCredit = await openNativeProfileSettings(ownerNativePage, {
        ...ownerDetails,
        creditEnabled: false,
      });
      await ownerCredit.click();
      await waitFor("the owner's renewed Git credit consent", async () => {
        const entries = await nativePreferences(ownerNativePage, ["git.coauthor.enabled"]);
        return entries["git.coauthor.enabled"] === true;
      });

      // The managed Pod replacement retains the existing profile and renewed consent.
      await kubectl(
        "delete",
        "pod",
        pod.metadata.name,
        "--namespace",
        topology.gatewayPlacement,
        "--wait=true",
        "--timeout=120s",
      );
      await waitForReadyGatewayPod(ownedTopology, activeRevision.id, pod.metadata.uid);
      await ownerNativePage.reload({ waitUntil: "domcontentloaded" });
      await waitForStockUi(ownerNativePage);
      assert.equal((await nativeProfile(ownerNativePage, "operator.admin")).id, ownerProfile.id);
      await assertOrganizationCredit(ownerNativePage, ownerDetails.name, ownerDetails.email, true);
      await openNativeProfileSettings(ownerNativePage, { ...ownerDetails, creditEnabled: true });
      await ownerNativePage.goto(ownerChatUrl, { waitUntil: "domcontentloaded" });
      await waitForStockUi(ownerNativePage);
      await nativePage.reload({ waitUntil: "domcontentloaded" });
      await waitForStockUi(nativePage);
    },
  );

  // After Pod replacement, withdrawing one OIDC grant must leave the owner's stream intact.
  const stillOwner = await recordNativeChatTurn(
    ownerNativePage,
    "oidc-owner-live-" + randomUUID(),
    ownerFrames,
    media,
    "oidc-owner-live",
  );
  const stillOperator = await recordNativeChatTurn(
    nativePage,
    "oidc-operator-live-" + randomUUID(),
    frames,
    media,
    "oidc-operator-live",
  );
  assert.equal(stillOwner.socket.isClosed(), false);
  assert.equal(stillOperator.socket.isClosed(), false);
  await Promise.all([
    stillOperator.socket.waitForEvent("close", { timeout: 30_000 }),
    (async () => {
      const revoked = await topology.adminRequest(
        "DELETE",
        policyPath + "/access-bindings/" + operatorBinding.id,
      );
      assert.equal(revoked.status, 204);
    })(),
  ]);
  assert.equal((await operatorRequest("GET", agentPath + "/native-admin")).status, 403);
  assert.equal(stillOwner.socket.isClosed(), false, "withdrawal must not close the owner's stream");
  await waitFor("OIDC operator's authorization-denied close audit", async () => {
    const audit = await topology.observerPool.query(
      "SELECT id FROM occ.audit_events WHERE actor_id = $1 AND resource_id = $2 AND action = 'openclaw.agents.native_admin.websocket.close' AND details->'nativeAdmin'->>'closeReason' = 'authorization_denied'",
      [carol.principalId, created.data.id],
    );
    return audit.rowCount > 0 ? true : undefined;
  });
  const unaffectedMarker = "oidc-owner-after-withdrawal-" + randomUUID();
  const unaffectedReply = await recordNativeChatTurn(
    ownerNativePage,
    unaffectedMarker,
    ownerFrames,
    media,
    "oidc-owner-after-withdrawal",
  );
  await assertNativeAttribution(
    ownerNativePage,
    unaffectedReply,
    ownerProfile.id,
    unaffectedMarker,
  );
  await bind(carol, operatorBinding.roleId, "agent", created.data.id);
  await nativePage.reload({ waitUntil: "domcontentloaded" });
  await waitForStockUi(nativePage);
  assert.equal((await nativeProfile(nativePage, "operator.sessions.write")).id, operatorProfile.id);
  await assertChatAdministrationDenied(nativePage, ownerSubject);
  const regrantMarker = "oidc-regrant-" + randomUUID();
  const regrantReply = await recordNativeChatTurn(
    nativePage,
    regrantMarker,
    frames,
    media,
    "oidc-regrant",
  );
  await assertNativeAttribution(nativePage, regrantReply, operatorProfile.id, regrantMarker);
  await assertDelegationSecretRecovery(
    {
      ...topology,
      agent: created.data,
      revision: activeRevision,
      gatewayPod: await waitForReadyGatewayPod(
        { ...topology, agent: created.data },
        activeRevision.id,
      ),
    },
    ownerNativePage,
    ownerProfile.id,
  );
  await nativePage.screenshot({ path: join(media, "oidc-operator-chat.png"), fullPage: true });

  // Both sessions target the same live revision. Exercise the HTTP endpoint
  // independently of the native chat above, before allowing the operator to stop it.
  for (const [request, interact, operate] of [
    [operatorRequest, true, false],
    [operateOnly, false, true],
  ]) {
    const access = await request("GET", agentPath + "/permissions");
    assert.equal(access.status, 200);
    assert.equal(access.data.interact, interact);
    assert.equal(access.data.operate, operate);
    assert.equal(access.data.administer, false);
  }
  const chatPath = `/agents/${created.data.id}/chat`;
  const marker = `oidc-http-${randomUUID()}`;
  const prompt = `Reply with exactly this token and no other text: ${marker}`;
  const turn = { messages: [{ role: "user", content: prompt }] };
  const completion = await operatorRequest("POST", chatPath, turn);
  assert.equal(completion.status, 200);
  assert.equal(completion.object, "chat.completion");
  const reply = completion.choices[0].message;
  assert.equal(reply.role, "assistant");
  assert.ok(reply.content.includes(marker) && !reply.content.includes(prompt), "HTTP model reply");
  assert.equal((await operateOnly("POST", chatPath, turn)).status, 403);
  assert.equal((await operateOnly("GET", agentPath + "/native-admin")).status, 403);
  const copiedLink = await linkedPage.context().newPage();
  assert.equal((await copiedLink.goto(status.data.origin)).status(), 403);
  await assert.rejects(
    nativeRpc(copiedLink, "users.self"),
    /Gateway users\.self connection failed/,
  );
  await copiedLink.close();

  // A successful Stop must actually remove this Agent's Gateway, even with open chats.
  const stopped = await operateOnly("POST", agentPath + "/stop");
  assert.equal(stopped.status, 202);
  assert.equal(stopped.data.desiredRuntimeState, "stopped");
  await waitFor("the operator's Stop to remove the OIDC Agent's Gateway Pod", async () => {
    const pods = await resources(
      "pods",
      topology.gatewayPlacement,
      "-l",
      `openclaw.dev/agent=${created.data.id},openclaw.dev/workload-role=gateway`,
    );
    return pods.length === 0 ? true : undefined;
  });
  context.diagnostic(
    "The Chat recipient could not stop the Agent (403) and received native and HTTP model replies. The operations-only user could not open native or HTTP chat (403), including a copied link and a fresh WebSocket, then stopped the same Agent (202) and its Gateway Pod exited.",
  );
  context.diagnostic(
    "Real Keycloak sign-in enabled owner create/deploy and owner/operator model turns with distinct native creator/sender profiles. Password/OIDC methods on one account reused its profile; reconnect and retained-storage Pod replacement preserved identities and attribution. Spoofed owner identity and browser key did not grant native HTTP/WS administration; sibling access was denied.",
  );
}
