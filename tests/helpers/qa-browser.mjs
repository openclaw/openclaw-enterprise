import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:tls";
import { chromium } from "playwright";
import { prepareQaConsoleTheme } from "./qa-installation.mjs";
import { waitFor } from "./qa-wait.ts";
import { submitChatTurnWithAssistantProof, waitForStockUi } from "./native-ui-chat.ts";

// A missing Email field can mean the Console failed to load or is still checking
// the session or sign-in policy. Record only fixed labels, statuses and counts.
async function openQaConsoleLogin(page, f, themed) {
  const origin = new URL(f.consoleUrl).origin;
  const routes = new Map([
    ["/console/", "document"],
    ["/console/console.mjs", "entry"],
    ["/api/auth/session", "session"],
    ["/api/auth/providers", "providers"],
  ]);
  const requests = new Map();
  const scripts = [];
  let pageErrors = 0;
  function track(request) {
    const url = new URL(request.url());
    if (url.origin !== origin) {
      return;
    }
    const name = routes.get(url.pathname);
    if (name) {
      requests.set(name, request);
    }
    if (request.resourceType() === "script") {
      scripts.push(request);
    }
  }
  function pageError() {
    pageErrors += 1;
  }
  function scriptFailures() {
    const failed = scripts.filter(
      (request) => request.failure() || request.existingResponse()?.status() >= 400,
    );
    return {
      failedScripts: failed.length,
      networkChangedScripts: failed.filter(
        (request) =>
          !request.existingResponse() &&
          request.failure()?.errorText === "net::ERR_NETWORK_CHANGED",
      ).length,
    };
  }
  page.on("request", track);
  page.on("pageerror", pageError);
  try {
    const document = await page.goto(f.consoleUrl + "/console/");
    if (themed) {
      assert.equal(await page.title(), "Example Agents");
    }
    const email = page.getByLabel("Email", { exact: true });
    if (f.controlPlane === "compose") {
      const reload = page.getByRole("button", { name: "Reload page", exact: true });
      // The Console can show recovery after the load event. Chromium cancels
      // queued imports when a network interface changes.
      await email.or(reload).waitFor();
      if (await reload.isVisible()) {
        const failures = scriptFailures();
        assert.ok(
          document?.ok() &&
            pageErrors === 0 &&
            !requests.has("session") &&
            !requests.has("providers") &&
            failures.failedScripts > 0 &&
            failures.failedScripts === failures.networkChangedScripts,
          "Console startup failed before sign-in",
        );
        await f.record("console-login-reload", failures);
        requests.clear();
        scripts.length = 0;
        await reload.click();
      }
    }
    await email.fill(f.credentials.email);
  } catch (error) {
    // Never wait for a stalled request or replace the original Playwright error.
    try {
      const evidence = { pageErrors, ...scriptFailures() };
      for (const [name, request] of requests) {
        evidence[name] = {
          status: request.existingResponse()?.status() ?? null,
          failed: request.failure() !== null,
          ended: request.timing().responseEnd >= 0,
        };
      }
      await f.record("console-login-failure", evidence);
    } catch {
      // Diagnostics are best effort.
    }
    throw error;
  } finally {
    page.off("request", track);
    page.off("pageerror", pageError);
  }
}

export async function createQaBrowser(f, { themed }) {
  if (themed) {
    await prepareQaConsoleTheme(f);
  }
  const nativeHost = `native.${f.cluster}.oce.localhost`;
  let nativeOrigin;
  const ca = f.browserCA ?? join(f.directory, "browser-ca.crt");
  const caFiles = [ca];
  let relay;
  let upstream;
  const sockets = new Set();
  if (f.useNativeRelay) {
    const key = join(f.directory, "browser-tls.key");
    // The native relay has its own identity; preserve the launcher's Console CA.
    const relayCa = join(f.directory, "native-browser-ca.crt");
    await f.run("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      relayCa,
      "-days",
      "2",
      "-subj",
      `/CN=${nativeHost}`,
      "-addext",
      `subjectAltName=DNS:${nativeHost}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ]);
    caFiles.push(relayCa);
    relay = createServer(
      { key: await readFile(key), cert: await readFile(relayCa), minVersion: "TLSv1.2" },
      (socket) => {
        if (!upstream) {
          socket.destroy();
          return;
        }
        const target = connect(upstream.port, "127.0.0.1");
        for (const connection of [socket, target]) {
          sockets.add(connection);
          connection.once("close", () => sockets.delete(connection));
        }
        socket.pipe(target);
        target.pipe(socket);
        socket.on("error", () => target.destroy());
        target.on("error", () => socket.destroy());
      },
    );
    await new Promise((accept, reject) => {
      relay.once("error", reject);
      // Port 0: the relay's port is read once bound, so nothing else can take it first.
      relay.listen(0, "127.0.0.1", accept);
    });
    nativeOrigin = `https://${nativeHost}:${relay.address().port}`;
    f.resources.after(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((accept) => relay.close(accept));
    });
  }
  // Add/remove only this run's CA nickname. Neither global certificate bypasses
  // nor Playwright ignoreHTTPSErrors are acceptable proof of trusted TLS.
  const database = join(homedir(), ".pki", "nssdb");
  await mkdir(database, { recursive: true, mode: 0o700 });
  try {
    await stat(join(database, "cert9.db"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    await f.run("certutil", ["-N", "--empty-password", "-d", `sql:${database}`]);
  }
  for (const [index, file] of caFiles.entries()) {
    const nickname = `oce-qa-${f.suffix}-${index}`;
    await f.run("certutil", [
      "-A",
      "-d",
      `sql:${database}`,
      "-n",
      nickname,
      "-t",
      "C,,",
      "-i",
      file,
    ]);
    f.resources.after(() => f.run("certutil", ["-D", "-d", `sql:${database}`, "-n", nickname]));
  }
  const browser = await chromium.launchPersistentContext(join(f.directory, "browser-profile"), {
    headless: true,
    chromiumSandbox: true,
    ...(process.env.OCC_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.OCC_TEST_BROWSER_EXECUTABLE }
      : {}),
    args: [`--host-resolver-rules=MAP *.${f.cluster}.oce.localhost 127.0.0.1`],
    ignoreHTTPSErrors: false,
  });
  f.resources.after(() => browser.close());
  const page = await browser.newPage();
  await openQaConsoleLogin(page, f, themed);
  await page.getByLabel("Password").fill(f.credentials.password);
  const signedIn = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/auth/sign-in/email" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  assert.equal((await signedIn).status(), 200, "console sign-in must succeed");
  // An authenticated API read disambiguates a still-visible login page.
  const authenticated = await page.evaluate(async () => (await fetch("/installation")).status);
  assert.equal(authenticated, 200);
  await f.record("console", {
    authenticated: true,
    origin: f.consoleUrl,
    tls: new URL(f.consoleUrl).protocol === "https:",
  });
  return {
    page,
    nativeOrigin,
    async verifyCredentialSource(agent) {
      const credentials = await browser.newPage();
      const base = `/namespaces/${agent.namespaceId}`;
      const inventory = `${base}/credential-sources`;
      const name = `qa-console-${randomUUID()}`;
      const value = `synthetic-console-${randomUUID()}`;
      const configurationPath = `${base}/configurations/${agent.configurationId}`;
      const configuration = await f.api("GET", configurationPath);
      const findSource = async () =>
        (await f.api("GET", inventory)).find((item) => item.name === name);
      const saveBindings = (secretBindings) =>
        f.api("PATCH", configurationPath, { values: configuration.values, secretBindings });
      let configurationChanged = false;
      try {
        await credentials.goto(
          `${f.consoleUrl}/console/credentials?namespace=${agent.namespaceId}`,
        );
        await credentials.getByRole("button", { name: "Create Credential Source" }).click();
        const create = credentials.getByRole("dialog", { name: "Create Credential Source" });
        await create.getByLabel("Preset or Connection Template").selectOption("plain");
        await create.getByLabel("Source name", { exact: true }).fill(name);
        await create.getByLabel("Credential value", { exact: true }).fill(value);
        await create.getByRole("button", { name: "Create Source", exact: true }).click();
        const row = credentials
          .getByRole("table", { name: "Credential Sources" })
          .getByRole("row")
          .filter({ hasText: name });
        await row.waitFor();
        const source = await findSource();
        assert.ok(source, "the Controller must persist the Source created in Console");
        await row.getByRole("button", { name: "Replace value" }).click();
        const replace = credentials.getByRole("dialog", {
          name: "Replace Credential Source value",
        });
        await replace.getByLabel("New credential value").fill(`${value}-replacement`);
        await replace.getByRole("button", { name: "Replace value" }).click();
        await credentials.getByText(`${name} was updated.`, { exact: true }).waitFor();

        const remove = async () => {
          await row.getByRole("button", { name: "Delete Source" }).click();
          const dialog = credentials.getByRole("dialog", { name: "Delete Credential Source" });
          const response = credentials.waitForResponse(
            (result) =>
              new URL(result.url()).pathname === `${inventory}/${source.id}` &&
              result.request().method() === "DELETE",
          );
          await dialog.getByRole("button", { name: "Delete Source" }).click();
          return (await response).status();
        };

        // A draft binding must block deletion even before a revision uses the Source.
        configurationChanged = true;
        await saveBindings({
          ...configuration.secretBindings,
          QA_CONSOLE_CREDENTIAL: { source: source.ref },
        });
        assert.equal(await remove(), 409);
        const blocked = credentials.getByRole("dialog", { name: "Delete Credential Source" });
        await blocked.getByText(/still references the credential source/i).waitFor();
        await blocked.getByRole("button", { name: "Cancel" }).click();
        await saveBindings(configuration.secretBindings ?? {});
        configurationChanged = false;
        assert.equal(await remove(), 204);
        assert.equal(await findSource(), undefined);
        await f.record(`${agent.preset}-console-secrets`, {
          agentId: agent.id,
          configurationId: agent.configurationId,
          sourceId: source.id,
          created: true,
          replaced: true,
          referenceBlockedDeletion: true,
          deleted: true,
        });
      } finally {
        try {
          if (configurationChanged) {
            await saveBindings(configuration.secretBindings ?? {});
          }
          // The create request can commit even if its response is lost.
          const owned = await findSource();
          if (owned) {
            await f.api("DELETE", `${inventory}/${owned.id}`);
          }
        } finally {
          await credentials.close();
        }
      }
    },
    async verifyNamespaceDeletionBlockers(agent) {
      const namespacesPage = await browser.newPage();
      try {
        const namespace = await f.api("GET", `/namespaces/${agent.namespaceId}`);
        await namespacesPage.goto(`${f.consoleUrl}/console/namespaces?namespace=${namespace.id}`);
        await namespacesPage
          .getByRole("button", { name: `Delete ${namespace.name}`, exact: true })
          .click();
        const refused = namespacesPage.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === `/namespaces/${namespace.id}` &&
            response.request().method() === "DELETE",
        );
        await namespacesPage.getByRole("button", { name: "Delete Namespace", exact: true }).click();
        assert.equal((await refused).status(), 409);
        // A deployed Agent in this run's Namespace must block real teardown and appear in the dialog.
        const blockers = namespacesPage.getByRole("dialog", {
          name: "Namespace still contains resources",
          exact: true,
        });
        await blockers.getByText(agent.id, { exact: true }).waitFor();
        await blockers.getByText(agent.configurationId, { exact: true }).waitFor();
        assert.equal((await f.api("GET", `/namespaces/${namespace.id}`)).status, "ready");
        await blockers.getByRole("button", { name: "View Agents", exact: true }).click();
        assert.equal(new URL(namespacesPage.url()).searchParams.get("namespace"), namespace.id);
        await namespacesPage.getByRole("link", { name: agent.name, exact: true }).waitFor();
        await f.record(`${agent.preset}-console-namespace-deletion`, {
          namespaceId: namespace.id,
          agentId: agent.id,
          configurationId: agent.configurationId,
          nonemptyDeletionRefused: true,
          cleanupNavigationScoped: true,
        });
      } finally {
        await namespacesPage.close();
      }
    },
    async verify(agent) {
      let operation = "native UI Console branding";
      try {
        assert.equal(await page.locator(".sidebar .brand-name").textContent(), "Example Agents");
        assert.equal(
          await page.locator(".sidebar .brand img").getAttribute("src"),
          "/console/theme/logo.png",
        );
        operation = "native UI Gateway discovery";
        const gateway = f.useNativeRelay
          ? await f.gatewayUrl(agent)
          : { pod: await f.pod(agent, "gateway") };
        operation = "native UI origin discovery";
        let origin = nativeOrigin;
        if (f.useNativeRelay) {
          upstream = new URL(gateway.url);
        } else {
          const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}/native-admin`;
          const status = await page.evaluate(async (path) => {
            const response = await fetch(path);
            return { status: response.status, body: await response.json() };
          }, path);
          assert.equal(status.status, 200);
          assert.equal(status.body.data.status, "available");
          assert.equal(status.body.data.activeRevisionId, agent.revision.id);
          origin = status.body.data.origin;
        }
        operation = "native UI trusted navigation";
        const native = await browser.newPage();
        const frames = [];
        native.on("websocket", (socket) => {
          assert.equal(new URL(socket.url()).origin, origin.replace(/^http/, "ws"));
          socket.on("framereceived", (frame) => frames.push(frame));
        });
        try {
          const response = await native.goto(origin);
          assert.ok(response?.ok(), "native UI must load through its trusted endpoint");
          operation = "native UI WebSocket turn";
          const authenticate = f.useNativeRelay
            ? async () => {
                const credential = native.locator("#login-gate-credential");
                await credential.waitFor({ state: "attached", timeout: 60_000 });
                // The stock login failure view nests credentials in a collapsed
                // connection disclosure. Wait for that view before opening it.
                if (!(await credential.isVisible())) {
                  await native.locator("details.login-gate__connection > summary").click();
                }
                await credential.fill(gateway.gatewayPassword);
                await native.getByRole("button", { name: "Connect", exact: true }).click();
              }
            : undefined;
          await waitForStockUi(native);
          const nonce = `QA_NATIVE_${randomUUID()}`;
          await submitChatTurnWithAssistantProof(native, nonce, frames, waitFor, authenticate);
          operation = "native UI Gateway identity and proof";
          const current = await f.pod(agent, "gateway");
          assert.equal(current.metadata.uid, gateway.pod.metadata.uid);
          await f.record(`${agent.preset}-native-ui`, {
            agentId: agent.id,
            revisionId: agent.revision.id,
            podUid: current.metadata.uid,
            origin,
            trustedTls: true,
            assistantNonce: nonce,
            receivedFrames: frames.length,
          });
        } finally {
          const verificationOperation = operation;
          operation = "native UI cleanup";
          await native.close();
          await gateway.close?.();
          operation = verificationOperation;
        }
      } catch (error) {
        // The enclosing QA stage redacts and classifies the original failure.
        await test(operation, () => {
          throw new Error("Native UI check failed");
        });
        throw error;
      }
    },
  };
}
