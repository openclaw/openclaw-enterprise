import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { reservePort } from "../helpers/available-port.ts";
import { chromiumTrustArg, startHttpsIngress } from "../helpers/console-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import { namedOidcProviders } from "../helpers/postgres-sign-in-test-boundaries.ts";
import {
  clientAddresses,
  defaultInstallSettings,
  oidcUpgradeSettings,
} from "../helpers/production-sign-in.mjs";

async function takeBearer(page: Page) {
  const dialog = page.getByRole("dialog", { name: "SCIM bearer token" });
  await dialog.waitFor();
  const input = dialog.getByLabel("SCIM bearer token", { exact: true });
  assert.equal(await input.getAttribute("type"), "password");
  await dialog.getByRole("button", { name: "Show token", exact: true }).click();
  assert.equal(await input.getAttribute("type"), "text");
  const bearer = await input.inputValue();
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(bearer), "Expected a generated SCIM bearer");
  await dialog.getByRole("button", { name: "Hide token", exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  return bearer;
}

test(
  "Console administers persisted SCIM enablement and bearer lifecycle",
  requiresPostgres,
  async (t) => {
    const resources: {
      app?: SignInApp;
      browser?: Browser;
      ingress?: Awaited<ReturnType<typeof startHttpsIngress>>;
    } = {};
    const reservation = await reservePort();
    t.after(() => reservation.release());
    const host = "console.example.test";
    const origin = "https://" + host + ":" + reservation.port;
    const baseSecrets = {
      "occ-auth/secret": randomBytes(32).toString("base64url"),
      "occ-oidc-login/client-id": "scim-console-client",
      "occ-oidc-login/client-secret": randomBytes(32).toString("base64url"),
    };
    const fixture = await preparePostgresSignInInstallation(
      t,
      () => [resources.browser, resources.ingress, resources.app],
      {
        oidc: true,
        email: "scim-console-owner@example.test",
        password: randomBytes(24).toString("base64url"),
        secrets: baseSecrets,
      },
    );
    const { admin } = await fixture.onboard({ remoteAddress: clientAddresses()() });

    await t.test(
      "reports named_oidc_unsupported when named OIDC providers are configured",
      async (subtest) => {
        const namedReservation = await reservePort();
        subtest.after(() => namedReservation.release());
        const namedOrigin = "https://" + host + ":" + namedReservation.port;
        const { corp, partner } = namedOidcProviders(subtest, {
          corp: {
            issuer: {
              issuer: "https://corp.idp.example.test/",
              authorizationUrl: "https://corp.idp.example.test/authorize",
              tokenUrl: "https://corp.idp.example.test/oauth/token",
              jwksUrl: "https://corp.idp.example.test/.well-known/jwks.json",
            },
            clientId: "scim-named-corp-client",
            clientSecret: randomBytes(24).toString("base64url"),
          },
          partner: {
            issuer: {
              issuer: "https://partner.idp.example.test/",
              authorizationUrl: "https://partner.idp.example.test/authorize",
              tokenUrl: "https://partner.idp.example.test/oauth/token",
              jwksUrl: "https://partner.idp.example.test/.well-known/jwks.json",
            },
            clientId: "scim-named-partner-client",
            clientSecret: randomBytes(24).toString("base64url"),
          },
        });
        let namedApp: SignInApp | undefined;
        let namedIngress: Awaited<ReturnType<typeof startHttpsIngress>> | undefined;
        let namedBrowser: Browser | undefined;
        try {
          namedApp = await fixture.composeApp(
            {
              ...defaultInstallSettings,
              OCC_AUTH_BASE_URL: namedOrigin,
              OCC_AUTH_RECOVERY_USER_ID: admin.id,
              OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
              OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
              OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.example.test",
              OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
              ...corp.settings,
              ...partner.settings,
              OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
              OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: "Partner SSO",
            },
            { secrets: { ...baseSecrets, ...corp.secrets, ...partner.secrets } },
          );
          const namedUpstream = new URL(await namedApp.listen({ host: "127.0.0.1", port: 0 }));
          namedIngress = await startHttpsIngress({
            port: namedReservation.port,
            upstreamPort: Number(namedUpstream.port),
            originHost: host,
            tls: undefined,
            reusePort: namedReservation.reusePort,
          });
          await namedReservation.release();
          namedBrowser = await chromium.launch({
            headless: true,
            chromiumSandbox: true,
            ...(process.env.OCC_TEST_BROWSER_EXECUTABLE
              ? { executablePath: process.env.OCC_TEST_BROWSER_EXECUTABLE }
              : {}),
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
            args: [
              "--no-proxy-server",
              "--host-resolver-rules=MAP " + host + " 127.0.0.1",
              chromiumTrustArg([namedIngress.cert]),
            ],
          });
          const namedPage = await namedBrowser.newPage();
          const namedPageErrors: string[] = [];
          namedPage.on("pageerror", (error) => namedPageErrors.push(error.message));
          await namedPage.goto(namedOrigin + "/console/settings");
          await namedPage.getByRole("button", { name: "Recovery sign-in", exact: true }).click();
          await namedPage.getByLabel("Email", { exact: true }).fill(admin.email);
          await namedPage.getByLabel("Password", { exact: true }).fill(admin.password);
          const namedScimStatus = namedPage.waitForResponse(
            (response) =>
              response.url() === namedOrigin + "/api/auth/scim" &&
              response.request().method() === "GET",
          );
          await namedPage.getByRole("button", { name: "Sign in", exact: true }).click();
          const namedStatusResponse = await namedScimStatus;
          assert.equal(namedStatusResponse.status(), 200);
          const statusBody = (await namedStatusResponse.json()) as {
            data?: { oidc?: unknown; availability?: unknown };
          };
          assert.equal(statusBody.data?.oidc, null);
          assert.deepEqual(statusBody.data?.availability, {
            available: false,
            reason: "named_oidc_unsupported",
          });

          const namedSection = namedPage.locator(".scim-administration");
          await namedSection
            .getByText("Named OIDC providers (SCIM unsupported)", { exact: true })
            .waitFor();
          await namedSection
            .getByText(
              "SCIM provisioning requires flat single-provider OIDC settings and is unavailable with named OIDC providers.",
              { exact: true },
            )
            .waitFor();
          assert.equal(
            await namedSection
              .getByText("Configure OIDC sign-in in the control plane before enabling SCIM.")
              .count(),
            0,
          );
          const enableButton = namedSection.getByRole("button", {
            name: "Enable SCIM",
            exact: true,
          });
          assert.equal(await enableButton.getAttribute("aria-disabled"), "true");
          assert.equal(await enableButton.getAttribute("aria-describedby"), "scim-prerequisite");
          assert.deepEqual(namedPageErrors, []);
        } finally {
          await namedBrowser?.close();
          await namedIngress?.close();
          await namedApp?.close();
        }
      },
    );
    const app = await fixture.composeApp({
      ...oidcUpgradeSettings(admin.id),
      OCC_AUTH_BASE_URL: origin,
      OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
      OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.example.test",
      OCC_SCIM_SOURCE: "scim-console",
      OCC_SCIM_ANCHOR: "sub",
      OCC_AUTH_OIDC_SCOPES: "openid email",
      OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
        admission: { groupsClaim: "groups", anyOf: ["admitted"] },
        createAccount: { enabled: true, role: null },
        groupIds: [],
      }),
    });
    resources.app = app;
    const upstream = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
    const ingress = await startHttpsIngress({
      port: reservation.port,
      upstreamPort: Number(upstream.port),
      originHost: host,
      tls: undefined,
      reusePort: reservation.reusePort,
    });
    resources.ingress = ingress;
    await reservation.release();
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(process.env.OCC_TEST_BROWSER_EXECUTABLE
        ? { executablePath: process.env.OCC_TEST_BROWSER_EXECUTABLE }
        : {}),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP " + host + " 127.0.0.1",
        chromiumTrustArg([ingress.cert]),
      ],
    });
    resources.browser = browser;
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(origin + "/console/settings");
    await page.getByRole("button", { name: "Recovery sign-in", exact: true }).click();
    await page.getByLabel("Email", { exact: true }).fill(admin.email);
    await page.getByLabel("Password", { exact: true }).fill(admin.password);
    const scimStatus = page.waitForResponse(
      (response) =>
        response.url() === origin + "/api/auth/scim" && response.request().method() === "GET",
    );
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const statusResponse = await scimStatus;
    const statusHeaders = await statusResponse.request().allHeaders();
    assert.equal(
      statusResponse.status(),
      200,
      "SCIM status GET must admit the browser (Origin " +
        (statusHeaders.origin ?? "absent") +
        ", Sec-Fetch-Site " +
        (statusHeaders["sec-fetch-site"] ?? "absent") +
        ")",
    );
    const section = page.locator(".scim-administration");
    const action = (name: string) => section.getByRole("button", { name, exact: true });
    const accessWarning = section.getByText(
      /unprovisioned users.*existing sessions.*password sessions.*transfer recovery/i,
    );
    await accessWarning.waitFor();

    // Simulate a refused write. The status read still reaches the API.
    await page.route(
      origin + "/api/auth/scim/enable",
      (route) => route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN" } } }),
      { times: 1 },
    );
    await action("Enable SCIM").click();
    await section.getByText(/permission denied.*administer this installation/i).waitFor();

    // The administrator configures the real PostgreSQL-backed source through the Console.
    await action("Enable SCIM").click();
    await section.locator(".scim-status").filter({ hasText: "Enabled" }).waitFor();
    await action("Generate bearer token").click();
    const first = await takeBearer(page);
    await action("Reload status").click();
    await action("Rotate bearer token").waitFor();
    assert.equal(await page.getByLabel("SCIM bearer token", { exact: true }).count(), 0);

    const scim = (method: string, path: string, bearer: string, body?: unknown) =>
      fetch(new URL("/scim/v2/" + path, upstream), {
        method,
        headers: {
          authorization: "Bearer " + bearer,
          ...(body === undefined ? {} : { "content-type": "application/scim+json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const created = await scim("POST", "Users", first, {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      externalId: randomUUID(),
      userName: "scim-console-user@example.test",
      active: true,
      emails: [{ value: "scim-console-user@example.test", primary: true }],
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { id?: unknown };
    assert.ok(typeof createdBody.id === "string");
    const userPath = "Users/" + createdBody.id;

    assert.equal((await scim("GET", "Groups", first)).status, 404);
    await action("Enable group provisioning").click();
    await action("Disable group provisioning").waitFor();
    assert.equal((await scim("GET", "Groups", first)).status, 200);
    // A stale expected version must leave group sync on and reload controller state.
    await page.route(
      origin + "/api/auth/scim/groups/disable",
      (route) => route.continue({ postData: JSON.stringify({ expectedVersion: 0 }) }),
      { times: 1 },
    );
    await action("Disable group provisioning").click();
    await section.getByText(/configuration changed/i).waitFor();
    assert.equal((await scim("GET", "Groups", first)).status, 200);
    await action("Disable group provisioning").click();
    await action("Enable group provisioning").waitFor();
    assert.equal((await scim("GET", "Groups", first)).status, 404);
    await action("Enable group provisioning").click();
    await action("Disable group provisioning").waitFor();

    // Lose a real, committed rotation and withhold the first audit readback.
    // The Console must prevent another write until it verifies the recorded change.
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      let lost = false;
      window.fetch = async (input, options) => {
        const response = await original(input, options);
        const path = new URL(response.url).pathname;
        if (response.ok && path === "/api/auth/scim/token/rotate") {
          lost = true;
          throw new TypeError("Response lost");
        }
        if (lost && path === "/api/auth/scim") {
          window.fetch = original;
          const payload = (await response.json()) as { data: { lastOperation: string | null } };
          payload.data.lastOperation = null;
          return Response.json(payload);
        }
        return response;
      };
    });
    let rotations = 0;
    page.on("request", (request) => {
      if (request.url() === origin + "/api/auth/scim/token/rotate") {
        rotations++;
      }
    });
    await action("Rotate bearer token").click();
    await section.getByText(/outcome is unknown/i).waitFor();
    assert.equal(await action("Rotate bearer token").count(), 0);
    await action("Reload SCIM configuration").click();
    await section.getByText(/value is unavailable/i).waitFor();
    assert.equal(await page.getByLabel("SCIM bearer token", { exact: true }).count(), 0);
    assert.equal(rotations, 1);
    assert.equal((await scim("GET", userPath, first)).status, 401);
    await action("Rotate bearer token").click();
    const second = await takeBearer(page);
    assert.ok(second !== first, "Rotation must return a new bearer");
    assert.equal((await scim("GET", userPath, first)).status, 401);
    assert.equal((await scim("GET", userPath, second)).status, 200);

    // Only account creation resumes. Canceling must leave the directory and bearer usable.
    await action("Disable SCIM").click();
    const confirmation = page.getByRole("dialog", { name: "Disable SCIM?" });
    await confirmation
      .getByText(/OIDC rules can again create accounts for eligible users/)
      .waitFor();
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await confirmation.waitFor({ state: "detached" });
    assert.equal((await scim("GET", userPath, second)).status, 200);
    await action("Disable SCIM").click();
    await confirmation.getByRole("button", { name: "Disable SCIM" }).click();
    await section.locator(".scim-status").filter({ hasText: "Disabled" }).waitFor();
    assert.equal((await scim("GET", userPath, second)).status, 401);
    assert.equal(await action("Generate bearer token").count(), 0);
    await action("Reload status").click();
    await accessWarning.waitFor();
    await action("Enable SCIM").click();
    await section.locator(".scim-status").filter({ hasText: "Enabled" }).waitFor();
    assert.equal((await scim("GET", userPath, second)).status, 401);
    await action("Generate bearer token").click();
    const third = await takeBearer(page);
    assert.equal((await scim("GET", "Groups", third)).status, 404);
    assert.equal((await scim("DELETE", userPath, third)).status, 204);
    await action("Revoke bearer token").click();
    await action("Generate bearer token").waitFor();
    assert.equal((await scim("GET", "Schemas", third)).status, 401);
    await action("Generate bearer token").click();
    const fourth = await takeBearer(page);
    assert.equal((await scim("GET", "Schemas", fourth)).status, 200);
    assert.deepEqual(pageErrors, []);

    await t.test(
      "surfaces an already-enabled SCIM source under named OIDC providers and lets the administrator disable it",
      async (subtest) => {
        const recoveryReservation = await reservePort();
        subtest.after(() => recoveryReservation.release());
        const recoveryOrigin = "https://" + host + ":" + recoveryReservation.port;
        const { corp, partner } = namedOidcProviders(subtest, {
          corp: {
            issuer: {
              issuer: "https://corp-recovery.idp.example.test/",
              authorizationUrl: "https://corp-recovery.idp.example.test/authorize",
              tokenUrl: "https://corp-recovery.idp.example.test/oauth/token",
              jwksUrl: "https://corp-recovery.idp.example.test/.well-known/jwks.json",
            },
            clientId: "scim-recovery-corp-client",
            clientSecret: randomBytes(24).toString("base64url"),
          },
          partner: {
            issuer: {
              issuer: "https://partner-recovery.idp.example.test/",
              authorizationUrl: "https://partner-recovery.idp.example.test/authorize",
              tokenUrl: "https://partner-recovery.idp.example.test/oauth/token",
              jwksUrl: "https://partner-recovery.idp.example.test/.well-known/jwks.json",
            },
            clientId: "scim-recovery-partner-client",
            clientSecret: randomBytes(24).toString("base64url"),
          },
        });
        let recoveryApp: SignInApp | undefined;
        let recoveryIngress: Awaited<ReturnType<typeof startHttpsIngress>> | undefined;
        let recoveryBrowser: Browser | undefined;
        try {
          recoveryApp = await fixture.composeApp(
            {
              ...defaultInstallSettings,
              OCC_AUTH_BASE_URL: recoveryOrigin,
              OCC_AUTH_RECOVERY_USER_ID: admin.id,
              OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
              OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
              OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.example.test",
              OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
              ...corp.settings,
              ...partner.settings,
              OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
              OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: "Partner SSO",
            },
            { secrets: { ...baseSecrets, ...corp.secrets, ...partner.secrets } },
          );
          const recoveryUpstream = new URL(
            await recoveryApp.listen({ host: "127.0.0.1", port: 0 }),
          );
          recoveryIngress = await startHttpsIngress({
            port: recoveryReservation.port,
            upstreamPort: Number(recoveryUpstream.port),
            originHost: host,
            tls: undefined,
            reusePort: recoveryReservation.reusePort,
          });
          await recoveryReservation.release();
          recoveryBrowser = await chromium.launch({
            headless: true,
            chromiumSandbox: true,
            ...(process.env.OCC_TEST_BROWSER_EXECUTABLE
              ? { executablePath: process.env.OCC_TEST_BROWSER_EXECUTABLE }
              : {}),
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
            args: [
              "--no-proxy-server",
              "--host-resolver-rules=MAP " + host + " 127.0.0.1",
              chromiumTrustArg([recoveryIngress.cert]),
            ],
          });
          const recoveryPage = await recoveryBrowser.newPage();
          const recoveryPageErrors: string[] = [];
          recoveryPage.on("pageerror", (error) => recoveryPageErrors.push(error.message));
          await recoveryPage.goto(recoveryOrigin + "/console/settings");
          await recoveryPage.getByRole("button", { name: "Recovery sign-in", exact: true }).click();
          await recoveryPage.getByLabel("Email", { exact: true }).fill(admin.email);
          await recoveryPage.getByLabel("Password", { exact: true }).fill(admin.password);
          const activeStatusWait = recoveryPage.waitForResponse(
            (response) =>
              response.url() === recoveryOrigin + "/api/auth/scim" &&
              response.request().method() === "GET",
          );
          await recoveryPage.getByRole("button", { name: "Sign in", exact: true }).click();
          const activeStatusResponse = await activeStatusWait;
          assert.equal(activeStatusResponse.status(), 200);
          const activeStatus = (await activeStatusResponse.json()) as {
            data?: {
              configured?: unknown;
              enabled?: unknown;
              sourceId?: unknown;
              oidc?: unknown;
              availability?: unknown;
            };
          };
          assert.equal(activeStatus.data?.configured, true);
          assert.equal(activeStatus.data?.enabled, true);
          assert.equal(activeStatus.data?.sourceId, "scim-console");
          assert.equal(activeStatus.data?.oidc, null);
          assert.deepEqual(activeStatus.data?.availability, {
            available: false,
            reason: "named_oidc_unsupported",
          });

          const recoverySection = recoveryPage.locator(".scim-administration");
          await recoverySection.locator(".scim-status").filter({ hasText: "Enabled" }).waitFor();
          await recoverySection
            .getByText("Named OIDC providers (SCIM unsupported)", { exact: true })
            .waitFor();
          await recoverySection
            .getByText(
              "SCIM provisioning requires flat single-provider OIDC settings and is unavailable with named OIDC providers.",
              { exact: true },
            )
            .waitFor();
          const rotateButton = recoverySection.getByRole("button", {
            name: "Rotate bearer token",
            exact: true,
          });
          assert.equal(await rotateButton.getAttribute("aria-disabled"), "true");
          assert.equal(await rotateButton.getAttribute("aria-describedby"), "scim-prerequisite");

          const disableButton = recoverySection.getByRole("button", {
            name: "Disable SCIM",
            exact: true,
          });
          assert.equal(await disableButton.getAttribute("aria-disabled"), null);
          await disableButton.click();
          const disableDialog = recoveryPage.getByRole("dialog", { name: "Disable SCIM?" });
          await disableDialog.getByText(/If configured, OIDC enrollment rules resume/).waitFor();
          await disableDialog.getByRole("button", { name: "Disable SCIM", exact: true }).click();
          await recoverySection.getByText("SCIM is disabled.", { exact: true }).waitFor();
          await recoverySection.locator(".scim-status").filter({ hasText: "Disabled" }).waitFor();
          assert.equal((await scim("GET", "Schemas", fourth)).status, 401);

          await recoverySection.getByRole("button", { name: "Reload status", exact: true }).click();
          await recoverySection
            .locator(".scim-status")
            .filter({ hasText: "Not configured" })
            .waitFor();
          const enableButton = recoverySection.getByRole("button", {
            name: "Enable SCIM",
            exact: true,
          });
          assert.equal(await enableButton.getAttribute("aria-disabled"), "true");
          assert.deepEqual(recoveryPageErrors, []);
        } finally {
          await recoveryBrowser?.close();
          await recoveryIngress?.close();
          await recoveryApp?.close();
        }
      },
    );
  },
);
