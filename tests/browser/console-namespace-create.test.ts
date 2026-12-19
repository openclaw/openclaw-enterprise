import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import type { Locator, Page } from "playwright";

import {
  NamespaceListResponse,
  NamespaceSchema,
  type NamespaceWire,
} from "../../packages/contracts/src/api/resources.ts";
import type { AuditEvent } from "../../packages/contracts/src/index.ts";

import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { grantRole, restrict } from "../helpers/iam-grants.ts";
import { NAMESPACE_NAME_CONFLICT } from "../helpers/refusal-text.mjs";
import { NO_READABLE_NAMESPACES } from "../helpers/refusal-access.ts";
import {
  apiRequests,
  authorizationDenials,
  expectReachableReason,
  expectWriteAsksBeforeUnload,
  fileBrowser,
  hasFocus,
  holdRequests,
  login,
  newPage,
  pathRequests,
  settledView,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
} from "./console-fetch-accounting.ts";

const CONSOLE_NAMESPACE_CREATE_DENIED =
  "Creating a Namespace requires Namespace create in this Installation. Ask an Installation administrator to check your access.";
const ADMIN_NAMESPACE_CREATE_DENIED =
  "Creating a Namespace requires Namespace create in this Installation. Check whether an IAM Restriction applies.";

const require = createRequire(new URL("../../packages/contracts/package.json", import.meta.url));
const {
  Check,
}: {
  Check: {
    (schema: typeof NamespaceListResponse, value: unknown): value is NamespaceListResponse;
    (schema: typeof NamespaceSchema, value: unknown): value is NamespaceWire;
  };
} = require("typebox/value");

async function readNamespaces(fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>) {
  const listed = await fixture.request("GET", "/namespaces");
  assert.equal(listed.status, 200);
  const body: unknown = listed.body;
  assert.ok(Check(NamespaceListResponse, body), "expected a Namespace list from the controller");
  return body.data;
}

const browser = fileBrowser();
const REFUSED = `${CONSOLE_NAMESPACE_CREATE_DENIED} Then select Refresh.`;
const isPrimary = (locator: Locator) =>
  locator.evaluate((node) => node.classList.contains("button--primary"));
const creates = (requests: ReturnType<typeof apiRequests>) =>
  pathRequests(requests, "POST", "/namespaces");
// After the dialog closes and the list reloads, focus is on the new Create Namespace button
// (finding 2045). Bounded, so a lost focus fails here rather than at the test timeout.
const focusReturnsToOpener = (page: Page) =>
  page.waitForFunction(
    () => {
      const active = globalThis.document.activeElement;
      return (
        active?.isConnected &&
        active.tagName === "BUTTON" &&
        active.textContent === "Create Namespace" &&
        !active.closest("dialog")
      );
    },
    null,
    { timeout: 5_000 },
  );

test("create a Namespace from the console, then open its Agent workflow", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/namespaces");
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  // An Installation administrator gets creation as the page's primary action.
  assert.equal(await isPrimary(opener), true);
  await opener.click();
  let dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  await dialog.getByLabel("Namespace name").fill("Cancelled team");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await opener.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.equal(creates(requests).length, 0);

  await opener.click();
  dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  const name = dialog.getByLabel("Namespace name");
  assert.equal(await name.inputValue(), "");
  await name.fill("   ");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog.getByText("Namespace name is required.").waitFor();
  assert.equal(await name.getAttribute("aria-invalid"), "true");
  assert.equal(creates(requests).length, 0);

  // Hold the real controller's response: Escape and repeated submission cannot abandon or
  // replay a write while its result is still pending.
  const create = await holdRequests(t, page, `${fixture.origin}/namespaces`, {
    method: "POST",
    afterServer: true,
  });
  await name.fill("  Support team  ");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog.getByRole("button", { name: "Creating…", exact: true }).waitFor();
  assert.equal(await name.isDisabled(), true);
  assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isDisabled(), true);
  // requestSubmit() fires submit even with the button disabled, so only the pending guard
  // stops a second write here.
  await dialog.locator("form").evaluate((form: HTMLFormElement) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), true);
  create.release();

  dialog = page.getByRole("dialog", { name: "Namespace created", exact: true });
  await dialog.getByRole("button", { name: "Open Agents" }).waitFor();
  assert.equal(
    await dialog.locator("#create-namespace-description").textContent(),
    "Support team has been created.",
  );
  const [createRequest] = creates(requests);
  assert.equal(creates(requests).length, 1);
  assert.ok(createRequest);
  assert.deepEqual(createRequest.body, { name: "Support team" });
  const created = (await readNamespaces(fixture)).find((item) => item.name === "Support team");
  assert.ok(created);
  assert.equal(created.status, "provisioning");
  assert.ok(
    fixture.auditSink
      .list()
      .some(
        (event: AuditEvent) =>
          event.action === "openclaw.namespaces.create" &&
          event.resource.id === created.id &&
          event.actorId,
      ),
  );

  await dialog.getByRole("button", { name: "Open Agents" }).click();
  await page.waitForURL(new RegExp(`/console/agents\\?namespace=${created.id}`));
  const view = page.locator(settledView);
  await view.getByRole("heading", { name: "No Agents yet", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Namespace", { exact: true }).inputValue(), created.id);
  await view.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.locator("#create-agent-form").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("namespace"), created.id);
});

test("a Namespace name conflict keeps the form editable for correction", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  await fixture.createNamespace("Existing team");
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  const name = dialog.getByLabel("Namespace name");
  const requests = apiRequests(page, fixture.origin);
  await name.fill(" Existing team ");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  // The API's own sentence: a live Namespace has the name (not one a deleted Namespace keeps).
  const conflict = dialog.getByRole("alert").filter({ hasText: NAMESPACE_NAME_CONFLICT });
  const described = dialog.getByRole("textbox", { description: NAMESPACE_NAME_CONFLICT });
  const withHelp = dialog.getByRole("textbox", {
    description: "Names cannot currently be changed.",
  });
  await conflict.waitFor();
  assert.equal(await described.count(), 1);
  assert.equal(await withHelp.count(), 1);
  // A taken name is the reader's to fix: no request ID beside it (finding 2102).
  assert.equal(await dialog.getByText(/Request ID/).count(), 0);
  assert.equal(await name.inputValue(), " Existing team ");
  await waitForEnabled(name);
  assert.equal(await name.evaluate((node) => node === node.ownerDocument.activeElement), true);
  // Editing the submitted name removes the stale warning. Returning to the trimmed
  // name restores it, without another request or a new validation barrier.
  await page.keyboard.press("End");
  await page.keyboard.type("2");
  assert.equal(await conflict.isVisible(), false);
  assert.equal(await described.count(), 0);
  assert.equal(await withHelp.count(), 1);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  assert.equal(await conflict.isVisible(), true);
  assert.equal(await described.count(), 1);
  assert.equal(await name.getAttribute("aria-invalid"), null);
  await name.fill("New team");
  assert.equal(creates(requests).length, 1);
  const url = page.url();
  const read = await holdRequests(t, page, `${fixture.origin}/namespaces`, {
    method: "GET",
    once: true,
    afterServer: true,
  });
  await name.press("Enter");
  assert.equal((await read.requested)?.status(), 200);
  const confirmation = page.getByRole("dialog", { name: "Namespace created", exact: true });
  const done = confirmation.getByRole("button", { name: "Done" });
  const agents = confirmation.getByRole("button", { name: "Open Agents" });
  assert.equal(await agents.count(), 0);
  assert.ok(await hasFocus(done));
  // Finish the same press even if the second action appears while Space is held.
  await page.keyboard.down("Space");
  read.release();
  await agents.waitFor();
  assert.ok(await hasFocus(done));
  await page.keyboard.up("Space");
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(page.url(), url);
  assert.equal(creates(requests).length, 2);
  await page.locator(settledView).getByRole("link", { name: "New team", exact: true }).waitFor();
  await focusReturnsToOpener(page);
});

test("a failed Namespace access check does not interrupt a press on Done", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const name = page.getByLabel("Namespace name");
  await name.fill("New team");
  // The initial list has loaded. Only hold the read after creation.
  const url = `${fixture.origin}/namespaces`;
  const read = await holdRequests(t, page, url, {
    method: "GET",
    once: true,
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."),
  });
  await name.press("Enter");
  await read.requested;
  const confirmation = page.getByRole("dialog", { name: "Namespace created", exact: true });
  const done = confirmation.getByRole("button", { name: "Done" });
  assert.ok(await hasFocus(done));
  await page.keyboard.down("Space");
  const response = page.waitForResponse(
    (reply) => reply.url() === url && reply.request().method() === "GET",
  );
  read.release();
  assert.equal((await response).status(), 503);
  await confirmation.getByRole("button", { name: "Check access again" }).waitFor();
  assert.ok(await hasFocus(done));
  await page.keyboard.up("Space");
  await confirmation.waitFor({ state: "hidden" });
  await focusReturnsToOpener(page);
});

// The dialog holds in-app navigation while Namespace creation is in flight; a reload or tab
// close asks first too, and stops asking once the answer comes, created or refused (finding 2181).
test("a reload asks first only while Namespace creation is in flight", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  await fixture.createNamespace("Existing team");
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  const name = dialog.getByLabel("Namespace name");
  const submit = () =>
    dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const url = `${fixture.origin}/namespaces`;
  await name.fill("Existing team");
  await expectWriteAsksBeforeUnload(t, page, url, {
    method: "POST",
    start: submit,
    settled: () =>
      dialog
        .getByRole("alert")
        .filter({ hasText: /Choose a different name/ })
        .waitFor(),
  });
  await name.fill("Reload team");
  await expectWriteAsksBeforeUnload(t, page, url, {
    method: "POST",
    start: submit,
    settled: () =>
      page
        .getByRole("dialog", { name: "Namespace created", exact: true })
        .getByRole("button", { name: "Open Agents" })
        .waitFor(),
  });
});

test("the Namespace name is checked at the field with the API's own rule", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  const name = dialog.getByLabel("Namespace name");
  const describedError = () =>
    name.evaluate(
      (node) =>
        (node.getAttribute("aria-describedby") ?? "")
          .split(" ")
          .map((id) => node.ownerDocument.getElementById(id))
          .find((described) => described?.classList.contains("field-error") && !described.hidden)
          ?.textContent ?? null,
    );

  // A pasted tab is refused as it arrives, before any submit.
  await name.fill("Tab\tteam");
  await dialog.getByText("Remove tabs, line breaks and other control characters").waitFor();
  assert.equal(await name.getAttribute("aria-invalid"), "true");
  assert.match((await describedError()) ?? "", /Remove tabs/);
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  // Clearing the name replaces the shown error with the required one.
  await name.fill("");
  await dialog.getByText("Namespace name is required.").waitFor();
  assert.match((await describedError()) ?? "", /is required/);

  // The API counts characters (code points), and a longer name is refused, not cut.
  const tooLong = "n".repeat(201);
  await name.fill(tooLong);
  await dialog.getByText("Use at most 200 characters.").waitFor();
  assert.equal(await name.inputValue(), tooLong);
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  assert.equal(creates(requests).length, 0);

  // A real server refusal (the client check bypassed on the wire) marks the field and links
  // the API's reason to it; an edit clears it.
  await page.route(`${fixture.origin}/namespaces`, (route) =>
    route.request().method() === "POST"
      ? route.continue({ postData: JSON.stringify({ name: "Tab\tteam" }) })
      : route.continue(),
  );
  await name.fill("Wire team");
  assert.equal(await name.getAttribute("aria-invalid"), null);
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await page.waitForFunction(
    () =>
      globalThis.document.getElementById("namespace-name")?.getAttribute("aria-invalid") === "true",
  );
  assert.match((await describedError()) ?? "", /operation contract.*\/name/);
  assert.equal(await dialog.getByText(/Request ID/).count(), 0);
  assert.equal(await name.isEnabled(), true);
  assert.equal(await name.evaluate((node) => node === node.ownerDocument.activeElement), true);
  await name.fill("Wire team 2");
  assert.equal(await name.getAttribute("aria-invalid"), null);
  await page.unroute(`${fixture.origin}/namespaces`);

  // 200 emoji are 400 UTF-16 code units but 200 characters: accepted and sent whole.
  const emoji = "\u{1F680}".repeat(200);
  await name.fill(emoji);
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await page.getByRole("dialog", { name: "Namespace created", exact: true }).waitFor();
  // The page records the body it sent; the route rewrote the first one on the wire.
  assert.deepEqual(
    creates(requests).map(({ body }) => body),
    [{ name: "Wire team" }, { name: emoji }],
  );
  await page.keyboard.press("Escape");
  await focusReturnsToOpener(page);
});

test("a rate-limited or malformed creation answer is reported, not shown as created", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const answers = [
    // A rate limit in front of the API: the route itself sends no 429.
    proxyErrorResponse(429),
    // A 201 whose Namespace is not provisioning does not match the creation contract.
    {
      status: 201,
      contentType: "application/json",
      json: { data: { id: "ns_fake", name: "Another team", status: "ready" } },
    },
  ];
  await page.route(`${fixture.origin}/namespaces`, (route) =>
    route.request().method() === "POST" ? route.fulfill(answers.shift()) : route.continue(),
  );
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  const name = dialog.getByLabel("Namespace name");
  const submit = dialog.getByRole("button", { name: "Create Namespace", exact: true });
  await name.fill("Odd team");
  await submit.click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: "Too many requests. Wait before trying again." })
    .waitFor();
  await waitForEnabled(name);
  await waitForEnabled(submit);
  await name.fill("Another team");
  assert.match(await dialog.getByRole("alert").innerText(), /Wait before trying again/);
  await submit.click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /Outcome unknown/ })
    .waitFor();
  assert.equal(await page.getByRole("dialog", { name: "Namespace created" }).count(), 0);
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByRole("button", { name: "Check Namespaces" }).click();
  await focusReturnsToOpener(page);
});

test("a created Namespace omitted for a create-only caller is unavailable to view", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  fixture.policy.roles.push({
    id: "role-namespace-creator",
    permissions: [{ action: "create", resourceKind: "namespace" }],
  });
  const creator = await fixture.createAccountWithPolicy("namespace-creator", (principal) => {
    fixture.policy.bindings.push({
      id: "binding-namespace-creator",
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: "role-namespace-creator",
    });
  });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/namespaces", creator.credentials);
  // Not an administrator, so not the primary action, but a create grant still works from it.
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  assert.equal(await isPrimary(opener), false);
  await opener.click();
  await page
    .getByRole("dialog", { name: "Create Namespace", exact: true })
    .getByLabel("Namespace name")
    .fill("Creator team");
  await page.getByRole("dialog").getByRole("button", { name: "Create Namespace" }).click();
  const dialog = page.getByRole("dialog", { name: "Namespace created", exact: true });
  await dialog
    .getByRole("status")
    .filter({
      hasText:
        "This Namespace is unavailable to view. Ask an Installation administrator to check its status and your access.",
    })
    .waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Open Agents" }).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Check access again" }).count(), 0);
  const done = dialog.getByRole("button", {
    name: "Done",
    description: /This Namespace is unavailable to view/,
  });
  assert.equal(await done.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.ok((await readNamespaces(fixture)).some((item) => item.name === "Creator team"));
  await done.click();
  await page.getByRole("heading", { name: NO_READABLE_NAMESPACES, exact: true }).waitFor();
  await focusReturnsToOpener(page);
});

for (const closeOnRetry of [false, true]) {
  test(
    closeOnRetry
      ? "closing a Namespace confirmation during the read does not replace a newer dialog"
      : "confirmed Namespace creation can check access again without creating twice",
    async (t) => {
      const fixture = await createConsoleAppFixture(t);
      await fixture.bootstrap();
      const team: unknown = await fixture.createNamespace("Existing team", { ready: true });
      assert.ok(Check(NamespaceSchema, team));
      let creatorId = "";
      const creator = await fixture.createAccountWithPolicy("namespace-creator", (principal) => {
        creatorId = principal.id;
        grantRole(fixture.policy, creatorId, {
          id: "role-create-namespace",
          permissions: { namespace: ["create"] },
        });
        grantRole(fixture.policy, creatorId, {
          id: "role-read-existing-team",
          namespaceId: team.id,
          permissions: { namespace: ["read"] },
        });
      });
      const { page } = await newPage(t, fixture, { browser });
      const requests = apiRequests(page, fixture.origin);
      await login(page, fixture, "/console/namespaces", creator.credentials);
      await page.getByRole("link", { name: "Existing team", exact: true }).waitFor();

      const collectionUrl = `${fixture.origin}/namespaces`;
      const isCollectionResponse = (method: string) =>
        page.waitForResponse(
          (response) => response.url() === collectionUrl && response.request().method() === method,
        );
      const unavailable = await holdRequests(t, page, collectionUrl, {
        method: "GET",
        once: true,
        fulfill: closeOnRetry
          ? null
          : apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."),
      });
      const namespaceName = `${"service_".repeat(24)}prod2026`;
      assert.equal(namespaceName.length, 200);
      const posted = isCollectionResponse("POST");
      const initialRead = page.waitForRequest(
        (request) => request.url() === collectionUrl && request.method() === "GET",
      );
      await submitCreate(page, namespaceName);
      assert.equal((await posted).status(), 201);
      await unavailable.requested;
      const dialog = page.getByRole("dialog", { name: "Namespace created", exact: true });
      await dialog
        .getByRole("status")
        .filter({ hasText: "Checking whether you can view this Namespace" })
        .waitFor();
      if (closeOnRetry) {
        const originalRequest = await initialRead;
        const timedOut = page.waitForEvent("requestfailed", {
          predicate: (request) => request === originalRequest,
          timeout: 5_000,
        });
        // Advance Chromium's native AbortSignal.timeout while the list has no HTTP response.
        const cdp = await page.context().newCDPSession(page);
        try {
          const budgetSpent = new Promise<void>((resolve) => {
            cdp.once("Emulation.virtualTimeBudgetExpired", () => resolve());
          });
          await cdp.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget: 15_001 });
          assert.match((await timedOut).failure()?.errorText ?? "", /ERR_ABORTED/);
          assert.equal(await originalRequest.response(), null);
          // Detaching does not end virtual time. A spent budget leaves the page clock paused, so
          // the retry's own 15 s deadline cannot fire while its answer is held below. Detaching
          // before the last millisecond is spent leaves the clock fast-forwarding instead, and
          // that deadline aborts the held retry at once.
          await budgetSpent;
        } finally {
          await cdp.detach();
        }
        unavailable.release();
      } else {
        const unavailableAnswer = isCollectionResponse("GET");
        unavailable.release();
        assert.equal((await unavailableAnswer).status(), 503);
      }
      const retry = dialog.getByRole("button", { name: "Check access again" });
      await retry.waitFor({ timeout: 5_000 });
      assert.equal(await dialog.getByRole("button", { name: "Open Agents" }).count(), 0);
      await dialog
        .getByRole("status")
        .filter({ hasText: "Access could not be confirmed." })
        .waitFor();
      assert.equal(await retry.evaluate((node) => node === node.ownerDocument.activeElement), true);
      const created = (await readNamespaces(fixture)).find((item) => item.name === namespaceName);
      assert.ok(created);
      if (!closeOnRetry) {
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const confirmation = dialog.getByText(`${namespaceName} has been created.`, {
            exact: true,
          });
          const layout = await confirmation.evaluate((node) => {
            const bounds = node.getBoundingClientRect();
            const dialogBounds = node.closest("dialog")!.getBoundingClientRect();
            const text = node.firstChild!;
            const suffix = node.ownerDocument.createRange();
            suffix.setStart(text, node.textContent!.indexOf("prod2026"));
            suffix.setEnd(text, suffix.startOffset + "prod2026".length);
            const suffixBounds = suffix.getBoundingClientRect();
            return {
              fits:
                node.scrollWidth <= node.clientWidth &&
                bounds.left >= dialogBounds.left &&
                bounds.right <= dialogBounds.right &&
                suffixBounds.width > 0 &&
                suffixBounds.right <= bounds.right,
              width: dialogBounds.width,
            };
          });
          assert.ok(layout.fits, `created name and suffix fit at ${width}px`);
          assert.ok(layout.width <= width);
        }
      }

      assert.ok(creatorId);
      grantRole(fixture.policy, creatorId, {
        id: "role-read-created-team",
        namespaceId: created.id,
        permissions: { namespace: ["read"], agent: ["read"] },
      });
      if (!closeOnRetry) {
        // Provisioning can finish while the confirmation waits for an explicit retry.
        const ready = await fixture.controller.handleNamespaceLifecycle(
          fixture.principal.id,
          created.id,
          "ready",
        );
        assert.equal(ready?.status, "ready");
      }
      const read = await holdRequests(t, page, collectionUrl, {
        method: "GET",
        once: true,
        afterServer: true,
      });
      const beforeRetry = requests.length;
      const retryRequest = page.waitForRequest(
        (request) => request.url() === collectionUrl && request.method() === "GET",
      );
      await retry.click();
      const response = await read.requested;
      assert.equal(response?.status(), 200);
      assert.equal(await retry.isDisabled(), true);
      const retryRequests = requests.slice(beforeRetry);
      assert.deepEqual(retryRequests, [{ method: "GET", path: "/namespaces", body: null }]);
      if (closeOnRetry) {
        const originalRequest = await retryRequest;
        const aborted = page.waitForEvent("requestfailed", {
          predicate: (request) => request === originalRequest,
        });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.match((await aborted).failure()?.errorText ?? "", /ERR_ABORTED/);
        await focusReturnsToOpener(page);
        const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
        await opener.click();
        const form = page.getByRole("dialog", { name: "Create Namespace", exact: true });
        const name = form.getByLabel("Namespace name");
        await name.fill("A different team");
        read.release();
        assert.equal(await name.inputValue(), "A different team");
        assert.equal(
          await name.evaluate((node) => node === node.ownerDocument.activeElement),
          true,
        );
        assert.equal(await dialog.count(), 0);
      } else {
        await retryRequest;
        const listed = isCollectionResponse("GET");
        read.release();
        const answer = await listed;
        assert.equal(answer.status(), 200);
        const body: unknown = await answer.json();
        assert.ok(Check(NamespaceListResponse, body));
        assert.equal(body.data.find((item) => item.id === created.id)?.status, "ready");
        const openAgents = dialog.getByRole("button", { name: "Open Agents" });
        await openAgents.waitFor();
        assert.equal(
          await dialog.locator("#create-namespace-description").textContent(),
          `${namespaceName} has been created.`,
        );
        await openAgents.click();
        await page.waitForURL(new RegExp(`/console/agents\\?namespace=${created.id}`));
      }
      assert.equal(creates(requests).length, 1);
    },
  );
}

test("a Namespace deleted before the access retry is unavailable to its administrator", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).waitFor();
  const url = `${fixture.origin}/namespaces`;
  const unavailable = await holdRequests(t, page, url, {
    method: "GET",
    once: true,
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."),
  });
  const namespaceName = "Team removed before retry";
  await submitCreate(page, namespaceName);
  await unavailable.requested;
  unavailable.release();
  const dialog = page.getByRole("dialog", { name: "Namespace created", exact: true });
  const retry = dialog.getByRole("button", { name: "Check access again" });
  await retry.waitFor();

  // Delete through the exact Namespace operation, then let the lifecycle worker mark it deleted.
  const created = (await readNamespaces(fixture)).find((item) => item.name === namespaceName);
  assert.ok(created);
  assert.equal((await fixture.request("DELETE", `/namespaces/${created.id}`)).status, 202);
  await fixture.controller.handleNamespaceLifecycle(fixture.principal.id, created.id, "deleted");

  const listed = page.waitForResponse(
    (response) => response.url() === url && response.request().method() === "GET",
  );
  await retry.click();
  const answer = await listed;
  assert.equal(answer.status(), 200);
  const body: unknown = await answer.json();
  assert.ok(Check(NamespaceListResponse, body));
  assert.equal(
    body.data.some((item) => item.id === created.id),
    false,
  );
  await dialog.getByText(`${namespaceName} has been created.`, { exact: true }).waitFor();
  const done = dialog.getByRole("button", {
    name: "Done",
    description: "This Namespace is unavailable to view. Check its status and access.",
  });
  await done.waitFor();
  assert.equal(await done.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.equal(await retry.count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Open Agents" }).count(), 0);
  assert.equal(creates(requests).length, 1);
});

test("a refused Namespace list read after creation offers access guidance", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).waitFor();
  const url = `${fixture.origin}/namespaces`;
  // An HTTP refusal is distinct from a successful collection response omitting the created ID.
  const refused = await holdRequests(t, page, url, {
    method: "GET",
    once: true,
    fulfill: proxyErrorResponse(403),
  });
  await submitCreate(page, "List access refused");
  await refused.requested;
  refused.release();

  const dialog = page.getByRole("dialog", { name: "Namespace created", exact: true });
  await dialog.getByText("List access refused has been created.", { exact: true }).waitFor();
  const done = dialog.getByRole("button", {
    name: "Done",
    description:
      "Access to the Namespaces list was denied. Check whether an IAM Restriction applies.",
  });
  await done.waitFor();
  assert.equal(await done.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.equal(await dialog.getByRole("button", { name: "Open Agents" }).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Check access again" }).count(), 0);
});

test("a member is not invited to create, and a real IAM denial disables Create Namespace", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const limited = await fixture.createAccountWithPolicy("namespace-member", () => {});
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/namespaces", limited.credentials);
  await page.getByRole("heading", { name: NO_READABLE_NAMESPACES, exact: true }).waitFor();
  // Not an Installation administrator: no filled primary and no invitation to create, but the
  // control stays usable, since a role may still grant Namespace creation (finding 2059).
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  const emptyText = page.locator(settledView).locator(".state-panel p");
  await waitForEnabled(opener);
  assert.equal(await isPrimary(opener), false);
  assert.equal(
    await emptyText.textContent(),
    "No Namespaces are shared with you. Ask an Installation administrator to give you access to one.",
  );
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  await dialog.getByLabel("Namespace name").fill("Forbidden team");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: CONSOLE_NAMESPACE_CREATE_DENIED }).waitFor();
  assert.equal(
    await dialog.getByRole("button", { name: "Create Namespace", exact: true }).isDisabled(),
    true,
  );
  // Nothing in the form can succeed now, so the name is not left editable as if it could.
  assert.equal(await dialog.getByLabel("Namespace name").isDisabled(), true);
  // Both stay in the Tab order, described by the refusal, and send nothing (finding 2935). The
  // name keeps its own help first.
  await expectReachableReason(
    page,
    dialog.getByRole("button", { name: "Create Namespace", exact: true }),
    CONSOLE_NAMESPACE_CREATE_DENIED,
  );
  await expectReachableReason(
    page,
    dialog.getByLabel("Namespace name"),
    `Unique within this Installation. Names cannot currently be changed. ${CONSOLE_NAMESPACE_CREATE_DENIED}`,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // The refusal is the API's answer for this person: the page stops offering creation, says
  // why, and keeps focus on that reason rather than on a disabled button.
  await page.getByRole("status").filter({ hasText: REFUSED }).waitFor();
  assert.equal(await opener.isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "Create Namespace", description: REFUSED }).count(),
    1,
  );
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent), REFUSED);
  assert.equal(
    await emptyText.textContent(),
    "No Namespaces are shared with you. Ask an Installation administrator to give you access to one.",
  );
  // The refused Create Namespace stays in the Tab order, described by the refusal, and opens
  // nothing (class of finding 2899).
  await expectReachableReason(page, opener, REFUSED);
  assert.equal(await dialog.count(), 0);
  // The page's Refresh offers creation again, as the refusal says (finding 2083); Escape after
  // the next refusal also leaves focus on it.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.locator(settledView).locator(".state-panel").waitFor();
  await waitForEnabled(opener);
  assert.equal(await page.locator("#namespace-create-refused").count(), 0);
  await opener.click();
  await dialog.getByLabel("Namespace name").fill("Forbidden team");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: CONSOLE_NAMESPACE_CREATE_DENIED }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await opener.isDisabled(), true);
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent), REFUSED);
  assert.equal(creates(requests).length, 2);
  assert.equal(
    (await readNamespaces(fixture)).some((item) => item.name === "Forbidden team"),
    false,
  );
  assert.ok(authorizationDenials(fixture.auditSink, "openclaw.namespaces.create").length > 0);
});

// Creates a Namespace through the open page's dialog and returns its error alert, if any.
async function submitCreate(page: Page, name: string) {
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  await dialog.getByLabel("Namespace name").fill(name);
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  return dialog;
}

// An old Namespaces URL can still select a Namespace the caller lost access to while another
// Namespace remains readable. The advice targets the readable fallback either way; the probe
// and the render must share that one answer, not ask twice (review: reuse-fallback-advice-read).
test("a load whose selected Namespace is unreadable shares one advice read", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha: unknown = await fixture.createNamespace("Alpha team", { ready: true });
  assert.ok(Check(NamespaceSchema, alpha), "expected the fixture's Alpha team Namespace");
  const hidden: unknown = await fixture.createNamespace("Hidden team", { ready: true });
  assert.ok(Check(NamespaceSchema, hidden), "expected the fixture's Hidden team Namespace");
  const member = await fixture.createAccountWithPolicy("selected-hidden", (principal) =>
    grantRole(fixture.policy, principal.id, {
      id: "role-read-alpha-only",
      namespaceId: alpha.id,
      resource: undefined,
      permissions: { namespace: ["read"] },
    }),
  );
  const { page } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  await login(page, fixture, `/console/namespaces?namespace=${hidden.id}`, member.credentials);
  await page
    .locator(settledView)
    .getByRole("link", { name: /Alpha team/ })
    .waitFor();
  await waitForIdleFetches(page);
  const advicePath = `/namespaces/${alpha.id}/permissions`;
  // One read feeds the access probe and the creation advice; the row's delete check is the other.
  assert.equal(await settledFetches(page, advicePath), 2);
});

// With Installation access already settled, a rebuild asks for the advice before it replaces
// the loading or retained view, so the loading status stays visible; if the answer fails, the
// list still renders (review: keep-namespace-loading-status).
test("a delayed advice answer keeps the loading status; a failed answer still renders the list", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const team: unknown = await fixture.createNamespace("Alpha team", { ready: true });
  assert.ok(Check(NamespaceSchema, team), "expected the fixture's Alpha team Namespace");
  const member = await fixture.createAccountWithPolicy("advice-late", (principal) =>
    grantRole(fixture.policy, principal.id, {
      id: "role-advice-late",
      namespaceId: team.id,
      resource: undefined,
      permissions: { namespace: ["read"] },
    }),
  );
  const { page } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  // Settle Installation access for this tab: load the page once, then navigate away.
  await login(page, fixture, "/console/namespaces", member.credentials);
  await page.locator(settledView).getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForIdleFetches(page);
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.locator(settledView).getByRole("heading", { name: "No Agents to show" }).waitFor();
  await waitForIdleFetches(page);
  // Hold every permissions read of the rebuild (the console retries a failed read), so the
  // advice read keeps failing after any retry the client makes.
  const alphaPermissions = `/namespaces/${team.id}/permissions`;
  const held = await holdRequests(t, page, fixture.origin + alphaPermissions, {
    method: "GET",
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."),
  });
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await held.requested;
  await page.getByText("Still checking…", { exact: true }).waitFor({ timeout: 5_000 });
  held.release();
  // A failed advice read leaves creation offered; the list renders regardless.
  await page.locator(settledView).getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForEnabled(page.getByRole("button", { name: "Create Namespace", exact: true }));
});

// The permission answer's known "no" keeps Create Namespace unavailable before any failed
// write, and Refresh asks again: after an administrator grants create, Refresh offers it.
// Navigation keeps the unavailable state; only Refresh (or a reload) re-asks.
test("a Refresh after an administrator grants Namespace create offers creation again", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const team: unknown = await fixture.createNamespace("Alpha team", { ready: true });
  assert.ok(Check(NamespaceSchema, team), "expected the fixture's Alpha team Namespace");
  const member = await fixture.createAccountWithPolicy("namespace-reader", (principal) =>
    grantRole(fixture.policy, principal.id, {
      id: "role-namespace-reader",
      namespaceId: team.id,
      resource: undefined,
      permissions: { namespace: ["read"], agent: ["read"] },
    }),
  );
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/namespaces", member.credentials);
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  // The answer is a known "no": the page does not invite the attempt, and sends none.
  await expectReachableReason(page, opener, REFUSED);
  assert.equal(await isPrimary(opener), false);
  assert.equal(await opener.isDisabled(), true);
  assert.equal(creates(requests).length, 0);
  // Another page and back keeps the unavailable state.
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.locator(settledView).getByRole("heading", { name: "No Agents to show" }).waitFor();
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.locator(settledView).getByText(REFUSED).waitFor();
  assert.equal(await opener.isDisabled(), true);

  grantRole(fixture.policy, member.principal.id, {
    id: "role-namespace-creator",
    namespaceId: undefined,
    resource: undefined,
    permissions: { namespace: ["create"] },
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .locator(settledView)
    .getByRole("link", { name: /Alpha team/ })
    .waitFor();
  assert.equal(await page.getByText(REFUSED).count(), 0);
  await waitForEnabled(opener);
  assert.equal(await opener.getAttribute("aria-describedby"), null);
  await submitCreate(page, "Granted team");
  await page.getByRole("dialog", { name: "Namespace created", exact: true }).waitFor();
  assert.ok((await readNamespaces(fixture)).some((item) => item.name === "Granted team"));
});

// An unknown administrator answer (the probe failed, not refused) keeps Create Namespace the
// page's primary action (finding 2087).
test("an unknown administrator answer keeps Create Namespace the primary action", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await page.route(`${fixture.origin}/observability`, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again.")),
  );
  const probed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/observability",
  );
  await login(page, fixture, "/console/namespaces");
  assert.equal((await probed).status(), 503);
  await page.locator(settledView).locator(".namespace-toolbar").waitFor();
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  assert.equal(await isPrimary(opener), true);
  // With no readable Namespace (the bootstrapped one is denied), the caller may be a member, so
  // the empty list still says who gives access (finding 2583).
  restrict(fixture.policy, "read", "namespace");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("heading", { name: NO_READABLE_NAMESPACES, exact: true }).waitFor();
  assert.equal(
    await page.locator(settledView).locator(".state-panel p").textContent(),
    "Create a Namespace if your access allows it, or ask an Installation administrator to give you access to one.",
  );
});

// A known "no" from the permission answer belongs to that account on every render until
// Refresh asks again; another account in the same tab is asked for its own answer.
test("a refused administrator's refusal stays with that account", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const member = await fixture.createAccountWithPolicy("namespace-member", () => {});
  const { page } = await newPage(t, fixture, { browser });
  restrict(fixture.policy, "create", "namespace");
  await login(page, fixture, "/console/namespaces");
  const opener = page.getByRole("button", { name: "Create Namespace", exact: true });
  // The IAM Driver's own answer is a known "no": the page says why and sends nothing,
  // before any failed write.
  const adminRefused = `${ADMIN_NAMESPACE_CREATE_DENIED} Then select Refresh.`;
  await expectReachableReason(page, opener, adminRefused);
  assert.equal(await isPrimary(opener), false);
  assert.equal(await opener.isDisabled(), true);
  assert.doesNotMatch(
    (await page.locator("#namespace-create-refused").textContent()) ?? "",
    /ask an Installation administrator/i,
  );

  // Sign out and in as another account without reloading the tab: with no readable Namespace
  // there is no answer to ask, so the member is offered creation; the API refuses the write.
  await page.locator(".account-toggle").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Email", { exact: true }).fill(member.credentials.email);
  await page.getByLabel("Password").fill(member.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: NO_READABLE_NAMESPACES, exact: true }).waitFor();
  await waitForEnabled(opener);
  assert.equal(await page.getByText(REFUSED).count(), 0);
  const dialog = await submitCreate(page, "Refused team");
  await dialog.getByRole("alert").filter({ hasText: CONSOLE_NAMESPACE_CREATE_DENIED }).waitFor();
  assert.ok(authorizationDenials(fixture.auditSink, "openclaw.namespaces.create").length > 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("status").filter({ hasText: REFUSED }).waitFor();

  // The restricted administrator signs in again: a fresh page still says why, without a click,
  // and not as the primary action.
  await page.locator(".account-toggle").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.locator(settledView).getByText(adminRefused).waitFor();
  assert.equal(await opener.isDisabled(), true);
  assert.equal(await isPrimary(opener), false);
});

test("a lost Namespace creation response requires inspection before another attempt", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  // Commit through the actual API, then lose only its response. This exercises an uncertain
  // outcome with a real saved Namespace, rather than a fabricated successful write.
  await page.route(`${fixture.origin}/namespaces`, async (route) => {
    if (route.request().method() !== "POST") {
      return route.continue();
    }
    await route.fetch();
    await route.abort("connectionreset");
  });
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  await dialog.getByLabel("Namespace name").fill("Uncertain team");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /Outcome unknown/ })
    .waitFor();
  // Create Namespace stays in the Tab order, described by the warning (finding 2935).
  await expectReachableReason(
    page,
    dialog.getByRole("button", { name: "Create Namespace", exact: true }),
    (await dialog.getByRole("alert").textContent())?.trim(),
  );
  await dialog.getByRole("button", { name: "Check Namespaces" }).click();
  await page
    .locator(settledView)
    .getByRole("link", { name: "Uncertain team", exact: true })
    .waitFor();
  assert.equal(creates(requests).length, 1);
  await focusReturnsToOpener(page);
});

// An unexpected failure keeps its request ID for support, unlike a refusal the reader can fix.
test("an unexpected Namespace creation failure shows its request ID", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await page.route(`${fixture.origin}/namespaces`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill(
          apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later.", {
            requestId: "req_00000000-0000-4000-8000-000000000503",
          }),
        )
      : route.continue(),
  );
  await login(page, fixture, "/console/namespaces");
  await page.getByRole("button", { name: "Create Namespace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Namespace", exact: true });
  await dialog.getByLabel("Namespace name").fill("Busy team");
  await dialog.getByRole("button", { name: "Create Namespace", exact: true }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /Outcome unknown/ })
    .waitFor();
  await dialog
    .getByText("Request ID: req_00000000-0000-4000-8000-000000000503", { exact: true })
    .waitFor();
});
