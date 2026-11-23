/// <reference lib="es2024.promise" />

import {
  openCreateSecretDialog,
  createModelCredentialSecret,
  enterManualModel,
  openAdvancedSettings,
  openCreateTab,
  assertAgentNameTaken,
  optionValues,
  recordMeterPaints,
  runProvisioningPolls,
  waitForProvisioningFailure,
  createAgentThroughForm,
  submitCreateAgent,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { Locator, Page, Response, Route } from "playwright";

import type {
  CreateAgentBody,
  CreateSecretBody,
  ProvisionAgentBody,
} from "../../packages/contracts/src/api/common.ts";
import type {
  AgentProvisioningStatusWire as ProvisioningStatus,
  AgentWire,
  IAMAccessBindingWire,
  NamespaceWire,
  PresetSummaryWire,
} from "../../packages/contracts/src/api/resources.ts";

import type { CredentialGatewayDriver } from "../../packages/contracts/src/index.ts";
import { Check } from "typebox/value";
import {
  CredentialSourceResponse,
  SecretResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { KubernetesConfigurationDriver } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { WORKSPACE_DEFAULTS_ID } from "../../packages/contracts/src/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture as createBaseConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { within } from "../helpers/wait-for.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  persistedDeploymentError,
  apiRequests,
  login,
  isRecord,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  recordLayoutShifts,
  secretOptionLabel,
  secretPostRequests,
  selectSecret,
  shippedPreset,
  takeLayoutShifts,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";

import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
} from "./console-fetch-accounting.ts";
import {
  nativeSandboxDriver,
  configurationPostRequests,
  routeInstallationProvisioning,
  routeInstallationWithoutProvisioning,
  agentPostRequests,
  raceAgentName,
} from "./console-agents-test-support.ts";
import { provisioningJob, routeProvisioningJob } from "./console-provisioning-job-fixture.ts";
import {
  AGENT_NAME_CONFLICT,
  CONSOLE_NAMESPACE_NOT_READY,
  GENERIC_DENIAL,
  NAMESPACE_NOT_READY,
  RESOURCE_CONFLICT,
  POD_QUOTA_FULL,
  PROVISIONING_DIFFERENT_PLAN,
  PROVISIONING_NOT_COMPLETED,
} from "../helpers/refusal-text.mjs";

import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

const defaultCodexPreset = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);
const createConsoleAppFixture = (t: TestContext, options = {}) =>
  createBaseConsoleAppFixture(t, { defaultPresets: [defaultCodexPreset], ...options });

function admission(requests: readonly ProvisionAgentBody[], attempt: number): ProvisionAgentBody {
  const request = requests[attempt - 1];
  assert.ok(request, `expected provisioning request ${attempt}`);
  return request;
}

// Cases moved unchanged from the first console-agents test file: provisioning retries, model
// selection, creation conflicts and duplicate-write guards. The file was split so the two parts run
// side by side in the Console Browser 2 lane. Name sibling test files only by suffix: CI Impact
// runs full CI for a test file that another file names.

// The Installation provisions dedicated Agents and the Namespace offers no repository choices.
async function routeDedicatedProvisioning(
  page: Page,
  fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>,
  namespace: NamespaceWire,
) {
  await routeInstallationProvisioning(page, fixture);
  await page.route(`**/namespaces/${namespace.id}/agents/repository-options`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [], meta: { requestId: "req_repository_choices" } }),
    }),
  );
}

test("Create keeps provisioning reads and retries on the admitted job", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision response identity", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const root = `/namespaces/${namespace.id}/agents/provision`;
  const url = `${root}/work_create`;
  const other = `${root}/work_other`;
  const job = { workId: "work_create", status: "queued", url };
  const requests = apiRequests(page, fixture.origin);
  const admissions: ProvisionAgentBody[] = [];
  const failure = { code: "PROVISIONING_FAILED", message: "Another job failed." };
  const otherJob = { workId: "work_other", url: other, status: "failed", error: failure };
  await page.route(`**${root}`, (route) => {
    const body: ProvisionAgentBody = route.request().postDataJSON();
    admissions.push(body);
    const { requestId } = body;
    const responses = [
      // An internally consistent admission for another request by the same caller.
      { ...otherJob, status: "queued", requestId: `req_${randomUUID()}` },
      // An older controller that did not identify the request.
      job,
      // The expected request and work ID with another job's URL.
      { ...job, requestId, url: other },
      { ...job, requestId },
    ];
    const provisioning = responses[admissions.length - 1];
    assert.ok(provisioning);
    return route.fulfill({ status: 202, json: { data: { provisioning } } });
  });
  await page.route(`**${other}*`, (route) => route.fulfill({ json: { data: otherJob } }));
  // The honest admission's first poll then returns a complete response for that other job.
  await page.route(`**${url}`, (route) =>
    route.fulfill({
      json: { data: { ...otherJob, requestId: admission(admissions, 1).requestId } },
    }),
  );
  await page.route(`**${url}/retry`, (route) =>
    route.fulfill({
      status: 202,
      json: {
        data: {
          ...job,
          requestId: admission(admissions, 1).requestId,
          status: "failed",
          error: {
            code: "PROVISIONING_REJECTED",
            message: "This job ended.",
          },
        },
      },
    }),
  );

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Provision response identity");
  await enterManualModel(page, "test-model-key");
  await page.getByRole("button", { name: "Create Agent" }).click();
  const alert = page.getByRole("alert");
  const retry = page.getByRole("button", { name: "Retry provisioning request" });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await alert
      .filter({
        hasText: "Retry resubmits the same request ID",
      })
      .waitFor();
    assert.equal(pathRequests(requests, "GET", other).length, 0);
    assert.equal(pathRequests(requests, "GET", url).length, 0);
    assert.equal(admissions.length, attempt);
    // The fourth admission is the honest one: the page polls its job once.
    await (attempt < 3 ? retry.click() : runProvisioningPolls(page, () => retry.click(), url, 1));
  }
  await alert.filter({ hasText: "Outcome unknown after provisioning admission" }).waitFor();
  assert.equal(admissions.length, 4);
  for (const body of admissions) {
    assert.deepEqual(body, admissions[0]);
  }
  await retry.click();
  await alert.filter({ hasText: /This job ended/ }).waitFor();
  assert.equal(pathRequests(requests, "POST", `${url}/retry`).length, 1);
  assert.equal(pathRequests(requests, "POST", `${other}/retry`).length, 0);
});

for (const malformed of ["revision ID", "error message"] as const) {
  test(`Create handles a terminal provisioning reply with malformed ${malformed}`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace(`Malformed ${malformed}`, { ready: true });
    // The job has already handed off a real saved Agent/version. Corrupt only its HTTP reply.
    const agent = await fixture.createAgent(
      namespace.id,
      "Malformed reply Agent",
      nativeValues("reply"),
    );
    const revision = await fixture.deployAgent(namespace.id, agent.id);
    const { page } = await newPage(t, fixture);
    await routeDedicatedProvisioning(page, fixture, namespace);
    const root = `/namespaces/${namespace.id}/agents/provision`;
    const work = provisioningJob(namespace.id, `work_${randomUUID()}`);
    const served = await routeProvisioningJob(page, fixture, work, null);
    const meta = { requestId: `req_${randomUUID()}` };
    const malformedMessage = { detail: "Unreadable provisioning message" };
    await page.route(`${fixture.origin}${work.url}`, (route) => {
      if (
        route.request().method() !== "GET" ||
        new URL(route.request().url()).pathname !== work.url
      ) {
        return route.continue();
      }
      return route.fulfill({
        status: 200,
        json: {
          data: work.job("failed", {
            requestId: served.requestId,
            phase: "handoff",
            agentId: agent.id,
            revisionId: malformed === "revision ID" ? 17 : revision.id,
            error: {
              code: "HARNESS_CREDENTIAL_BOOTSTRAP_FAILED",
              message:
                malformed === "error message"
                  ? malformedMessage
                  : "Credential initialization failed.",
            },
          }),
          meta,
        },
      });
    });
    const retryPath = `${work.url}/retry`;
    await page.route(`${fixture.origin}${retryPath}`, (route) => {
      if (
        route.request().method() !== "POST" ||
        new URL(route.request().url()).pathname !== retryPath
      ) {
        return route.continue();
      }
      return route.fulfill(
        apiErrorResponse(
          409,
          "RESOURCE_CONFLICT",
          "The Agent lifecycle does not allow provisioning retry.",
        ),
      );
    });
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.locator("#create-agent-form").waitFor();
    await page.getByLabel("Agent name").fill(agent.name);
    await enterManualModel(page, "test-malformed-reply-key");
    // Start the write trace after credential setup: submission must only admit this one job.
    const requests = apiRequests(page, fixture.origin);
    const responseAt = (method: string, path: string) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === method && response.url() === `${fixture.origin}${path}`,
      );
    const admittedResponse = responseAt("POST", root);
    const terminalResponse = responseAt("GET", work.url);
    const create = page.getByRole("button", { name: "Create Agent", exact: true });
    await runProvisioningPolls(page, () => create.click(), work.url, 1);
    const admitted = await admittedResponse;
    assert.equal(admitted.status(), 202);
    const accepted = await admitted.json();
    const submitted = pathRequests(requests, "POST", root)[0];
    const body = submitted?.body;
    assert.ok(body && typeof body === "object" && "requestId" in body);
    assert.equal(typeof body.requestId, "string");
    assert.equal(accepted.data.provisioning.requestId, body.requestId);
    assert.equal(accepted.data.provisioning.url, work.url);
    const httpRequestId: unknown = accepted.meta.requestId;
    assert.ok(
      typeof httpRequestId === "string" && httpRequestId.trim().length > 0,
      "admission includes a nonempty HTTP request ID",
    );
    assert.notEqual(
      httpRequestId,
      body.requestId,
      "HTTP request metadata is not the original provisioning request identity",
    );
    const terminal = await terminalResponse;
    assert.equal(terminal.status(), 200);
    const reply = await terminal.json();
    assert.equal(reply.data.status, "failed");
    assert.equal(reply.data.requestId, body.requestId);
    assert.equal(reply.data.workId, work.workId);
    assert.equal(reply.data.url, work.url);
    assert.equal(reply.data.agentId, agent.id);
    assert.equal(reply.meta.requestId, meta.requestId);
    assert.notEqual(reply.meta.requestId, body.requestId);
    assert.equal(reply.data.error.code, "HARNESS_CREDENTIAL_BOOTSTRAP_FAILED");
    assert.deepEqual(reply.data.revisionId, malformed === "revision ID" ? 17 : revision.id);
    assert.deepEqual(
      reply.data.error.message,
      malformed === "error message" ? malformedMessage : "Credential initialization failed.",
    );
    const writePaths = () =>
      nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]);
    assert.deepEqual(writePaths(), [["POST", root]]);
    assert.equal(served.submitted, 1);
    const alert = page.locator("#create-agent-form ~ p[role=alert]");
    const retry = page.getByRole("button", { name: "Retry provisioning request", exact: true });
    const link = page.getByRole("link", { name: "Open Agent and deployment details", exact: true });
    await alert.filter({ hasText: /\S/ }).waitFor();
    const feedback = await alert.innerText();
    if (malformed === "revision ID") {
      assert.match(feedback, /^Outcome unknown after provisioning admission/);
      assert.equal(await create.isDisabled(), true);
      assert.equal(
        await alert.getByRole("link").count(),
        0,
        "an invalid version must not offer recovery for a different or absent version",
      );
      assert.equal(await retry.isVisible(), true);
      const refusedResponse = responseAt("POST", retryPath);
      await retry.click();
      const refused = await refusedResponse;
      assert.equal(refused.status(), 409);
      assert.equal(
        (await refused.json()).error.message,
        "The Agent lifecycle does not allow provisioning retry.",
      );
      await alert.filter({ hasText: "resend the same request ID" }).waitFor();
      await waitForEnabled(create);
      assert.deepEqual(writePaths(), [
        ["POST", root],
        ["POST", retryPath],
      ]);
      assert.equal(served.submitted, 1, "retry refusal must not admit another job");
    } else {
      assert.match(feedback, /^Provisioning did not complete\./);
      assert.doesNotMatch(
        feedback,
        /\[object Object\]|Unreadable provisioning message|Outcome unknown|submit a new request/,
      );
      const href = await link.getAttribute("href");
      assert.ok(href);
      const target = new URL(href, fixture.origin);
      assert.equal(target.pathname, `/console/agents/${agent.id}`);
      assert.equal(target.searchParams.get("namespace"), namespace.id);
      assert.equal(target.searchParams.get("revision"), revision.id);
      assert.equal(await retry.isVisible(), false);
      assert.deepEqual(writePaths(), [["POST", root]]);
    }
  });
}

test("Dedicated Agent creation offers Retry only for a transient provisioning failure", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision outcomes", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const updatedAt = new Date().toISOString();
  const json = (data: unknown, status = 200) => ({
    status,
    contentType: "application/json",
    body: JSON.stringify({
      data,
      meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
    }),
  });
  // Each accepted request fails in the worker: first a taken name (permanent), then an
  // unavailable dependency (transient). Its retry is then rejected after the job created
  // the Agent, which only the job's retry can finish, and the next retry is refused
  // because the Agent's lifecycle changed. The third job is cancelled by deleting the Agent
  // it created (permanent; the Agent is gone, so the name is free again). The fourth job's
  // status is first unreadable, then it has succeeded.
  // Each job that gets far enough creates its own Agent.
  const agentIds = [2, 3, 4].map((job) => `agt_00000000-0000-4000-8000-00000000c0d${job}`);
  const failures = [
    {
      code: "PROVISIONING_REJECTED",
      message: AGENT_NAME_CONFLICT,
    },
    {
      code: "PROVISIONING_DEPENDENCY_UNAVAILABLE",
      message: PROVISIONING_NOT_COMPLETED,
    },
    {
      code: "PROVISIONING_CANCELLED",
      message: "Provisioning was cancelled because the Agent was deleted.",
      agentId: agentIds[1],
    },
  ];
  const bodies: ProvisionAgentBody[] = [];
  // Work slots by request ID and back: a recovery resend reuses its job's slot, so reads
  // map by slot, not by position in the recorded bodies.
  const slotByRequestId = new Map<string, number>();
  const workRequestIds = new Map<number, string>();
  let provisionPosts = 0;
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route, request) => {
    provisionPosts += 1;
    // The first request is lost in transit and its resend is rejected at admission, so
    // the API never admitted that request ID.
    if (provisionPosts === 1) {
      await route.abort("failed");
      return;
    }
    if (provisionPosts === 2) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "INVALID_REQUEST",
            message: "The request does not match the operation contract.",
          },
          meta: { requestId: "req_00000000-0000-4000-8000-000000000400" },
        }),
      });
      return;
    }
    const body: ProvisionAgentBody = request.postDataJSON();
    // Like the API, a known request ID returns its existing job; a new ID takes the next
    // work slot. Slots map by request ID, so a recovery resend reuses its job's slot.
    let work = slotByRequestId.get(body.requestId);
    if (work === undefined) {
      work = slotByRequestId.size + 1;
      slotByRequestId.set(body.requestId, work);
    }
    workRequestIds.set(work, body.requestId);
    bodies.push(body);
    const url = `/namespaces/${namespace.id}/agents/provision/work_${work}`;
    await route.fulfill(
      json(
        {
          provisioning: {
            requestId: body.requestId,
            workId: `work_${work}`,
            status: "queued",
            phase: "accepted",
            attemptCount: 0,
            updatedAt,
            url,
          },
        },
        202,
      ),
    );
  });
  let retries = 0;
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_2/retry`, async (route) => {
    retries += 1;
    if (retries > 1) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "RESOURCE_CONFLICT",
            message: RESOURCE_CONFLICT,
          },
          meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
        }),
      });
      return;
    }
    await route.fulfill(
      json(
        {
          provisioning: {
            requestId: workRequestIds.get(2),
            workId: "work_2",
            status: "failed",
            phase: "transport",
            attemptCount: 2,
            updatedAt,
            agentId: agentIds[0],
            url: `/namespaces/${namespace.id}/agents/provision/work_2`,
            error: {
              code: "PROVISIONING_REJECTED",
              message: PROVISIONING_NOT_COMPLETED,
            },
          },
        },
        202,
      ),
    );
  });
  // The job succeeded while its status was unreadable, so the API refuses its retry.
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_4/retry`, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "RESOURCE_CONFLICT",
          message: "Provisioning cannot retry after cancellation or deployment handoff.",
        },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
      }),
    }),
  );
  let work4Reads = 0;
  // After the API refuses work_2's retry, the job has finished: its next read succeeds.
  let work2Finished = false;
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_*`, async (route) => {
    const index = Number(new URL(route.request().url()).pathname.split("_").at(-1));
    const url = `/namespaces/${namespace.id}/agents/provision/work_${index}`;
    if (index === 2 && work2Finished) {
      await route.fulfill(
        json({
          requestId: workRequestIds.get(2),
          workId: "work_2",
          status: "succeeded",
          phase: "handoff",
          attemptCount: 2,
          updatedAt,
          agentId: agentIds[0],
          revisionId: "rev_00000000-0000-4000-8000-00000000c0d2",
          url,
        }),
      );
      return;
    }
    if (index === 4) {
      work4Reads += 1;
      await route.fulfill(
        work4Reads === 1
          ? {
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "DEPENDENCY_UNAVAILABLE", message: "Unavailable." },
                meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
              }),
            }
          : json({
              requestId: workRequestIds.get(4),
              workId: "work_4",
              status: "succeeded",
              phase: "handoff",
              attemptCount: 1,
              updatedAt,
              agentId: agentIds[2],
              revisionId: "rev_00000000-0000-4000-8000-00000000c0de",
              url,
            }),
      );
      return;
    }
    const failure = failures[index - 1];
    assert.ok(failure, `unexpected request for provisioning job ${index}`);
    const { agentId: createdAgentId, ...error } = failure;
    await route.fulfill(
      json({
        requestId: workRequestIds.get(index),
        workId: `work_${index}`,
        status: "failed",
        phase: "accepted",
        attemptCount: 1,
        updatedAt,
        ...(createdAgentId === undefined ? {} : { agentId: createdAgentId }),
        url,
        error,
      }),
    );
  });

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Taken name");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const retry = page.getByRole("button", { name: "Retry provisioning request" });
  const create = page.getByRole("button", { name: "Create Agent" });
  // Each accepted job is polled once before its answer shows; the fourth twice.
  const submitPolled = (work: number, reads = 1) =>
    runProvisioningPolls(
      page,
      () => create.click(),
      `/namespaces/${namespace.id}/agents/provision/work_${work}`,
      reads,
    );
  // The stub refuses the resend at admission.
  await create.click();
  await page
    .getByText(/^Outcome unknown\. Retry resubmits the same request ID and saved references\./)
    .waitFor();
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  // A 400 to the resend shows the request was never admitted, so the form unlocks.
  await retry.click();
  await page.getByText(/^The request does not match the operation contract\./).waitFor();
  assert.equal(await retry.isVisible(), false);
  await waitForEnabled(page.getByLabel("Agent name"));
  await page.getByLabel("Agent name").fill("Taken name");
  await submitPolled(1);
  await page
    .getByText(`${AGENT_NAME_CONFLICT} Select Create Agent to submit a new request.`)
    .waitFor();
  assert.equal(await retry.isVisible(), false);
  await waitForEnabled(page.getByLabel("Agent name"));
  // A job that lost the name to another request marks the field, as admission's 409 does.
  await assertAgentNameTaken(page);

  await page.getByLabel("Agent name").fill("Free name");
  await submitPolled(2);
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  assert.equal(await retry.isVisible(), true);
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  assert.equal(bodies.length, 2);
  const taken = admission(bodies, 1);
  const available = admission(bodies, 2);
  assert.equal(available.name, "Free name");
  // The failed job keeps its request ID, so the edited form submits a new one with the
  // same saved credential.
  assert.notEqual(available.requestId, taken.requestId);
  assert.deepEqual(available.harnessAuth, taken.harnessAuth);

  const retried = page.waitForResponse((response) => response.url().endsWith("/work_2/retry"));
  await retry.click();
  await retried;
  await page.getByRole("button", { name: "Retry provisioning request", disabled: false }).waitFor();
  assert.equal(retries, 1);
  assert.equal(await retry.isVisible(), true);
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);

  // A refused retry may hide a finished job, so the admitted identity is preserved: the
  // form stays locked and Create Agent resends the same request ID, which the API answers
  // with that job instead of admitting a duplicate.
  await retry.click();
  await page
    .getByText(
      "The provisioning job can no longer be retried. Select Create Agent to resend the same request ID.",
    )
    .waitFor();
  assert.equal(retries, 2);
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  work2Finished = true;
  // The resend carries the kept request ID and recovers the finished job.
  await submitPolled(2);
  await page.waitForURL(new RegExp(`/agents/${agentIds[0]}\\?`));
  assert.equal(bodies.length, 3);
  assert.equal(admission(bodies, 3).requestId, available.requestId);

  // A cancelled job cannot be retried; a fresh form submits a new request ID.
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Start without Preset" }).click();
  await page.getByLabel("Agent name").fill("Free again");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value-2");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  await submitPolled(3);
  await page
    .getByText(
      "Provisioning was cancelled because the Agent was deleted. Select Create Agent to submit a new request.",
    )
    .waitFor();
  assert.equal(bodies.length, 4);
  const cancelled = admission(bodies, 4);
  assert.notEqual(cancelled.requestId, available.requestId);
  assert.equal(await retry.isVisible(), false);
  await waitForEnabled(page.getByLabel("Agent name"));
  await submitPolled(4);
  // Retry calls the job's retry endpoint, which cannot recover a finished job; the text
  // must point at Create Agent for that case.
  await page
    .getByText(
      /^Outcome unknown after provisioning admission\. Retry resumes the accepted provisioning job, or retries it if it failed\. If the API refuses because the job finished, select Create Agent to resend the same request ID\./,
    )
    .waitFor();
  assert.equal(bodies.length, 5);
  const finished = admission(bodies, 5);
  assert.notEqual(finished.requestId, cancelled.requestId);
  // After an unknown outcome a refused retry may mean the job succeeded, so the request
  // ID is kept and Create Agent recovers the job instead of starting a new one.
  await retry.click();
  await page
    .getByText(
      /^The provisioning job can no longer be retried; it may have finished\. Select Create Agent to resend the same request ID and open its result\./,
    )
    .waitFor();
  // The kept request ID names the admitted job, so the plan stays locked: an edited
  // form would get 409 "different plan" from the API on every Create Agent.
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  assert.equal(await page.getByLabel("Service account token Secret").isDisabled(), true);
  await waitForEnabled(page.getByRole("button", { name: "Create Agent" }));
  await waitForEnabled(page.getByRole("button", { name: "Start over" }));
  await submitPolled(4, 2);
  await page.waitForURL(new RegExp(`/agents/${agentIds[2]}\\?`));
  assert.equal(bodies.length, 6);
  assert.equal(admission(bodies, 6).requestId, finished.requestId);
});

test("Dedicated Agent creation shows the API's named reason when a provisioning retry is refused", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision retry refusals", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const updatedAt = new Date().toISOString();
  const meta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
  const jobUrl = (work: number) => `/namespaces/${namespace.id}/agents/provision/work_${work}`;
  // Each job fails transiently, then the API refuses its retry: first with the generic
  // conflict text (a store race; controller refusals name a reason), then naming the
  // Secret that was deleted.
  const refusals = [
    RESOURCE_CONFLICT,
    "Secret sec_00000000-0000-4000-8000-00000000dead, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.",
  ];
  const requestIds: string[] = [];
  // After the API refuses a job's retry, that job has finished: its next read succeeds.
  const finished = new Set<number>();
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route) => {
    const { requestId }: ProvisionAgentBody = route.request().postDataJSON();
    // A recovery resend carries a known ID; only a new ID takes the next work slot.
    if (!requestIds.includes(requestId)) {
      requestIds.push(requestId);
    }
    const jobs = requestIds.indexOf(requestId) + 1;
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          provisioning: {
            requestId,
            workId: `work_${jobs}`,
            status: "queued",
            phase: "accepted",
            attemptCount: 0,
            updatedAt,
            url: jobUrl(jobs),
          },
        },
        meta,
      }),
    });
  });
  const routeJob = async (route: Route) => {
    const work = Number(new URL(route.request().url()).pathname.split("/")[5]?.split("_")[1]);
    if (route.request().method() === "GET" && finished.has(work)) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            requestId: requestIds[work - 1],
            workId: `work_${work}`,
            status: "succeeded",
            phase: "handoff",
            attemptCount: 1,
            updatedAt,
            agentId: `agt_00000000-0000-4000-8000-00000000c0d${work}`,
            revisionId: `rev_00000000-0000-4000-8000-00000000c0d${work}`,
            url: jobUrl(work),
          },
          meta,
        }),
      });
      return;
    }
    await route.fulfill(
      route.request().method() === "POST"
        ? {
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "RESOURCE_CONFLICT", message: refusals[work - 1] },
              meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
            }),
          }
        : {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              data: {
                requestId: requestIds[work - 1],
                workId: `work_${work}`,
                status: "failed",
                phase: "accepted",
                attemptCount: 1,
                updatedAt,
                url: jobUrl(work),
                error: {
                  code: "PROVISIONING_DEPENDENCY_UNAVAILABLE",
                  message: PROVISIONING_NOT_COMPLETED,
                },
              },
              meta,
            }),
          },
    );
  };
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_*`, routeJob);
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_*/retry`, routeJob);

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Refused retry");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const retry = page.getByRole("button", { name: "Retry provisioning request" });
  const create = page.getByRole("button", { name: "Create Agent" });
  // A refused retry whose job may have finished keeps the admitted identity: the form stays
  // locked and the resend recovers that job instead of admitting a duplicate.
  const submitAndFail = async () => {
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 100);
    const admission = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/provision`,
    );
    await create.click();
    await admission;
    await page.clock.runFor(1_500);
    await page
      .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
      .waitFor();
    await page.clock.resume();
  };
  await submitAndFail();
  await retry.click();
  await page
    .getByText(
      "The provisioning job can no longer be retried. Select Create Agent to resend the same request ID. Request ID: req_00000000-0000-4000-8000-000000000409",
      { exact: true },
    )
    .waitFor();
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  finished.add(1);
  await runProvisioningPolls(page, () => create.click(), jobUrl(1), 1);
  await page.waitForURL(/\/agents\/agt_00000000-0000-4000-8000-00000000c0d1/);

  // A deleted Secret makes the request unrecoverable: the refusal says to submit a new one,
  // so the form unlocks and the operator replaces the Secret and submits a fresh request.
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Start without Preset" }).click();
  await page.getByLabel("Agent name").fill("Refused retry again");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value-2");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const beforeReplace = requestIds.length;
  await runProvisioningPolls(page, () => create.click(), jobUrl(2), 1);
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  await retry.click();
  await page
    .getByText(
      `${refusals[1]} Replace the deleted resource, then select Create Agent to submit a new request. Request ID: req_00000000-0000-4000-8000-000000000409`,
      { exact: true },
    )
    .waitFor();
  assert.equal(await retry.isVisible(), false);
  // The unrecoverable request unlocks the form for the replacement.
  await waitForEnabled(page.getByLabel("Agent name"));
  await openCreateSecretDialog(page, "Service account token Secret");
  const replaceDialog = page.getByRole("dialog", { name: "Create model credential Secret" });
  await replaceDialog.getByLabel("Name", { exact: true }).fill("Replacement model key");
  await replaceDialog.getByLabel("Value", { exact: true }).fill("model-secret-value-3");
  await replaceDialog.getByRole("button", { name: "Create Secret", exact: true }).click();
  await replaceDialog.waitFor({ state: "hidden" });
  // Replacing the Secret submits once, under a fresh request ID.
  await runProvisioningPolls(page, () => create.click(), jobUrl(3), 1);
  assert.equal(requestIds.length, beforeReplace + 2);
  const replacement = requestIds.at(-1);
  assert.notEqual(replacement, requestIds[beforeReplace - 1]);
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
});

test("Create answers a different-plan replay refusal with a fresh request ID", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Different plan replay", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const updatedAt = new Date().toISOString();
  const meta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
  const conflictMeta = { requestId: "req_00000000-0000-4000-8000-000000000409" };
  const jobUrl = (work: number) => `/namespaces/${namespace.id}/agents/provision/work_${work}`;
  const requestIds: string[] = [];
  // The first submit admits a request whose job then fails. The refused retry leaves the
  // admitted identity for a resend, and the operator's edits change the plan under that ID:
  // the API refuses the replay as a different plan, and Create must answer with a fresh
  // request ID instead of replaying the refused one.
  let refuseReplay = false;
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route) => {
    const { requestId }: ProvisionAgentBody = route.request().postDataJSON();
    if (!requestIds.includes(requestId)) {
      requestIds.push(requestId);
    }
    if (refuseReplay && requestIds.length === 1) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "RESOURCE_CONFLICT", message: PROVISIONING_DIFFERENT_PLAN },
          meta: conflictMeta,
        }),
      });
      return;
    }
    const slot = requestIds.indexOf(requestId) + 1;
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          provisioning: {
            requestId,
            workId: `work_${slot}`,
            status: "queued",
            phase: "accepted",
            attemptCount: 0,
            updatedAt,
            url: jobUrl(slot),
          },
        },
        meta,
      }),
    });
  });
  const routeJob = async (route: Route) => {
    const work = Number(new URL(route.request().url()).pathname.split("/")[5]?.split("_")[1]);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data:
          work === 1
            ? {
                requestId: requestIds[0],
                workId: "work_1",
                status: "failed",
                phase: "accepted",
                attemptCount: 1,
                updatedAt,
                url: jobUrl(1),
                error: {
                  code: "PROVISIONING_DEPENDENCY_UNAVAILABLE",
                  message: PROVISIONING_NOT_COMPLETED,
                },
              }
            : {
                requestId: requestIds.at(-1),
                workId: "work_2",
                status: "succeeded",
                phase: "handoff",
                attemptCount: 1,
                updatedAt,
                url: jobUrl(2),
                agentId: "agt_00000000-0000-4000-8000-00000000c0d2",
                revisionId: "rev_00000000-0000-4000-8000-00000000c0d2",
              },
        meta,
      }),
    });
  };
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_*`, routeJob);
  // A finished or taken-over job cannot be retried, so the form keeps the admitted identity
  // for a Create Agent resend — the resend this test then refuses as a different plan.
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_1/retry`, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "RESOURCE_CONFLICT",
          message: "Provisioning cannot retry after cancellation or deployment handoff.",
        },
        meta: conflictMeta,
      }),
    }),
  );

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.getByRole("button", { name: "Start without Preset" }).click();
  await page.getByLabel("Agent name").fill("Different plan");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-different-plan");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  await runProvisioningPolls(page, () => create.click(), jobUrl(1), 1);
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  const retry = page.getByRole("button", { name: "Retry provisioning request" });
  await retry.click();
  await page.getByText("Select Create Agent to resend the same request ID").waitFor();
  // The edited plan makes the replay of the admitted ID a different plan; the refusal unlocks
  // the form, and the next submit must carry a fresh request ID.
  refuseReplay = true;
  await create.click();
  await page
    .getByText(
      "The Agent provisioning request ID has a different plan. Request ID: req_00000000-0000-4000-8000-000000000409",
      { exact: true },
    )
    .waitFor();
  assert.equal(requestIds.length, 1);
  assert.equal(await retry.isVisible(), false);
  await waitForEnabled(page.getByLabel("Agent name"));
  // The fresh request ID admits a new job, which succeeds and opens the Agent.
  await runProvisioningPolls(page, () => create.click(), jobUrl(2), 1);
  assert.equal(requestIds.length, 2);
  assert.notEqual(requestIds[1], requestIds[0]);
  await page.waitForURL(/\/agents\/agt_00000000-0000-4000-8000-00000000c0d2\?/);
});

// A channel binding names a Secret the channel editor selected, not the model credential, so a
// deleted-resource refusal naming it must drop that binding from the Configuration the form
// resubmits — the same recovery the model Secret case already has (PR #5036 review).
test("Create drops a channel Secret binding the API reports deleted", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Deleted channel binding", { ready: true });
  const slackSecret = await fixture.createSecret(
    namespace.id,
    "Existing Slack app token",
    "never-visible-existing-slack-app-token",
  );
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const updatedAt = new Date().toISOString();
  const meta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
  const conflictMeta = { requestId: "req_00000000-0000-4000-8000-000000000409" };
  const jobUrl = (work: number) => `/namespaces/${namespace.id}/agents/provision/work_${work}`;
  const requestIds: string[] = [];
  const bodies: ProvisionAgentBody[] = [];
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route) => {
    const body: ProvisionAgentBody = route.request().postDataJSON();
    bodies.push(body);
    const { requestId } = body;
    if (!requestIds.includes(requestId)) {
      requestIds.push(requestId);
    }
    const slot = requestIds.indexOf(requestId) + 1;
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          provisioning: {
            requestId,
            workId: `work_${slot}`,
            status: "queued",
            phase: "accepted",
            attemptCount: 0,
            updatedAt,
            url: jobUrl(slot),
          },
        },
        meta,
      }),
    });
  });
  const routeJob = async (route: Route) => {
    const work = Number(new URL(route.request().url()).pathname.split("/")[5]?.split("_")[1]);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data:
          work === 1
            ? {
                requestId: requestIds[0],
                workId: "work_1",
                status: "failed",
                phase: "accepted",
                attemptCount: 1,
                updatedAt,
                url: jobUrl(1),
                error: {
                  code: "PROVISIONING_DEPENDENCY_UNAVAILABLE",
                  message: PROVISIONING_NOT_COMPLETED,
                },
              }
            : {
                requestId: requestIds.at(-1),
                workId: "work_2",
                status: "succeeded",
                phase: "handoff",
                attemptCount: 1,
                updatedAt,
                url: jobUrl(2),
                agentId: "agt_00000000-0000-4000-8000-00000000c0d3",
                revisionId: "rev_00000000-0000-4000-8000-00000000c0d3",
              },
        meta,
      }),
    });
  };
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_*`, routeJob);
  // The retry is refused naming the channel Secret as deleted: the request is unrecoverable,
  // so the form unlocks with a fresh request ID and must not resubmit the deleted binding.
  const deletedSlackSecret =
    `Secret ${slackSecret.id}, which this provisioning request uses, was deleted.` +
    " Submit a new Agent provisioning request.";
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_1/retry`, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RESOURCE_CONFLICT", message: deletedSlackSecret },
        meta: conflictMeta,
      }),
    }),
  );

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.getByRole("button", { name: "Start without Preset" }).click();
  await page.getByLabel("Agent name").fill("Deleted channel binding");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  // Stage the Slack app token binding the form will resubmit with its Configuration.
  await page.getByRole("button", { name: "Configure Slack" }).click();
  const channelDialog = page.getByRole("dialog", { name: /^(Configure|Edit) Slack$/ });
  // The default direct-message policy requires allowed senders; disabled keeps the drawer valid.
  await channelDialog.getByLabel("Direct-message policy").selectOption("disabled");
  await selectSecret(channelDialog, "Slack app token", slackSecret);
  await channelDialog.getByRole("button", { name: "Apply channel settings" }).click();
  await channelDialog.waitFor({ state: "hidden" });
  const create = page.getByRole("button", { name: "Create Agent" });
  const retry = page.getByRole("button", { name: "Retry provisioning request" });
  await runProvisioningPolls(page, () => create.click(), jobUrl(1), 1);
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  const firstPlan = bodies[0]?.configuration as
    { secretBindings?: Record<string, { source: { id: string } }> } | undefined;
  assert.equal(firstPlan?.secretBindings?.SLACK_APP_TOKEN?.source.id, slackSecret.id);
  await retry.click();
  await page
    .getByText(
      `${deletedSlackSecret} Replace the deleted resource, then select Create Agent to submit a new request. Request ID: req_00000000-0000-4000-8000-000000000409`,
      { exact: true },
    )
    .waitFor();
  assert.equal(await retry.isVisible(), false);
  await waitForEnabled(page.getByLabel("Agent name"));
  // The dropped binding no longer shows in the channel editor the operator reopens.
  await page.getByRole("button", { name: "Edit Slack" }).click();
  assert.equal(await channelDialog.getByLabel("Slack app token").inputValue(), "");
  await channelDialog.getByRole("button", { name: "Apply channel settings" }).click();
  await channelDialog.waitFor({ state: "hidden" });
  // The replacement request carries a fresh request ID and no deleted Secret binding.
  await runProvisioningPolls(page, () => create.click(), jobUrl(2), 1);
  assert.equal(requestIds.length, 2);
  assert.notEqual(requestIds[1], requestIds[0]);
  const replacementPlan = bodies.at(-1)?.configuration as
    { secretBindings?: Record<string, { source: { id: string } }> } | undefined;
  assert.notEqual(replacementPlan?.secretBindings?.SLACK_APP_TOKEN?.source.id, slackSecret.id);
  assert.equal(replacementPlan?.secretBindings?.SLACK_APP_TOKEN, undefined);
  await page.waitForURL(/\/agents\/agt_00000000-0000-4000-8000-00000000c0d3\?/);
});

// Neutral deployment guidance is not an error, so neither its text nor its block's stripe takes the
// error colour.
async function assertNotErrorColour(locator: Locator) {
  const [colour, stripe, errorColour] = await locator.evaluate((node) => {
    const status = node.closest(".status");
    const view = node.ownerDocument.defaultView;
    if (!status || !view) {
      throw new Error("Expected the status inside the document");
    }
    const probe = node.ownerDocument.createElement("span");
    probe.style.color = "var(--color-danger)";
    node.ownerDocument.body.append(probe);
    const danger = view.getComputedStyle(probe).color;
    probe.remove();
    return [
      view.getComputedStyle(node).color,
      view.getComputedStyle(status).borderLeftColor,
      danger,
    ];
  });
  assert.notEqual(colour, errorColour);
  assert.notEqual(stripe, errorColour);
}

// An owner's Stop during the first deployment fails provisioning with REVISION_STOPPED. A Stop
// before the first revision is admitted cancels it (PROVISIONING_CANCELLED) but keeps the stopped
// Agent and its name, so "create a new Agent" would be refused as a duplicate. The create page
// names the stop without a cause to correct and links the kept Agent (finding 1376); it reads the
// Agent a cancelled job names to tell a Stop from a deletion.
test("Dedicated Agent creation distinguishes stopped, superseded and failed first deployments", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision stopped", { ready: true });
  // The Agent a cancelled job created and kept: stopped, with no versions.
  const kept = await fixture.createAgent(namespace.id, "Kept Agent", nativeValues("v1"));
  const stop = await fixture.request("POST", `/namespaces/${namespace.id}/agents/${kept.id}/stop`);
  assert.equal(stop.status, 202, JSON.stringify(stop.body));
  // An Agent whose job was cancelled by deleting it: still deleting, its name not yet free.
  const removed = await fixture.createAgent(namespace.id, "Removed Agent", nativeValues("v1"));
  const deletion = await fixture.request(
    "DELETE",
    `/namespaces/${namespace.id}/agents/${removed.id}`,
  );
  assert.equal(deletion.status, 202, JSON.stringify(deletion.body));
  const deployed = await fixture.createAgent(namespace.id, "Versioned Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, deployed.id);
  const handoff = {
    phase: "handoff",
    configurationId: deployed.configurationId,
    agentId: deployed.id,
    revisionId: revision.id,
  };
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const work = provisioningJob(namespace.id, "work_stopped");
  const meta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
  const cancelled = (agentId: string, by: "stopped" | "deleted") => ({
    agentId,
    error: {
      code: "PROVISIONING_CANCELLED",
      message: `Provisioning was cancelled because the Agent was ${by}.`,
    },
  });
  const unreadable = (status: number, code: string, message: string) => ({
    status,
    error: { code, message },
  });
  const superseded = "A newer deployment took over before this one was ready.";
  const revisionHref = `/console/agents/${deployed.id}?revision=${revision.id}&namespace=${namespace.id}`;
  const keptHref = `/console/agents/${kept.id}?namespace=${namespace.id}`;
  const unknown =
    "Provisioning was cancelled because the Agent was stopped. If the Agent still exists, open it and deploy a version; otherwise select Create Agent to submit a new request.";
  // Each submit returns the same job; each case changes which Agent it names, how it ended and
  // how that Agent reads. `href` is the Open Agent link, null when there is none. The retryable
  // failure stays last: the page keeps its accepted job, so the next Create Agent would retry it.
  const cases: {
    job: { agentId: string; revisionId?: string; error: { code?: string; message: string } };
    text: string;
    stopped?: boolean;
    // The sticky line's heading when the job stopped: with the checkpoint a readable reply
    // confirmed, or the bare sentence when the reply names none.
    stoppedHeading?: string;
    link?: string;
    href: string | null;
    read?: ReturnType<typeof unreadable>;
  }[] = [
    ...["REVISION_SUPERSEDED", "REPOSITORY_REVISION_SUPERSEDED"].map((code) => ({
      job: { ...handoff, error: { code, message: "Deployment was superseded." } },
      text: superseded,
      href: null,
    })),
    // The same message with an unknown or absent code still points to the failed version.
    ...["UNKNOWN", undefined].map((code) => ({
      job: {
        ...handoff,
        error: { ...(code && { code }), message: "Deployment was superseded." },
      },
      text: "Deployment was superseded. Open this Agent to see the failed version and its recovery actions.",
      href: revisionHref,
      link: "Open Agent and deployment details",
    })),
    {
      // Someone stopped the Agent while its first deployment was rolling out.
      job: {
        ...handoff,
        error: {
          code: "REVISION_STOPPED",
          message: "The Agent was stopped before its first deployment finished.",
        },
      },
      text: "The Agent was stopped before its first deployment finished. Open this Agent and deploy a new version when you want it running.",
      stopped: true,
      // The reply confirmed the handoff checkpoint, so the heading names it.
      stoppedHeading: "Provisioning stopped after the first deployment was handed off.",
      link: "Open Agent and deployment details",
      href: revisionHref,
    },
    {
      job: cancelled(kept.id, "stopped"),
      text: "Provisioning was cancelled because the Agent was stopped. Open this Agent and deploy a version when you want it running.",
      stopped: true,
      // The cancelled job's reply carries the Configuration phase, so the heading names it.
      stoppedHeading: "Provisioning stopped after Configuration and Agent created.",
      href: keptHref,
    },
    {
      // When the Agent cannot be read, the page cannot tell a Stop from a deletion: it offers both.
      job: cancelled(kept.id, "stopped"),
      read: unreadable(503, "DEPENDENCY_UNAVAILABLE", "A dependency is unavailable."),
      text: unknown,
      href: keptHref,
    },
    {
      // A deleted Agent is not kept: the page says so and offers a new request, with no link.
      job: cancelled(removed.id, "deleted"),
      text: "Provisioning was cancelled because the Agent was deleted. Select Create Agent to submit a new request.",
      href: null,
    },
    {
      // Only a 404 means the Agent is gone. A caller who may not read it (403) cannot tell a
      // Stop from a deletion either.
      job: cancelled(kept.id, "stopped"),
      read: unreadable(403, "FORBIDDEN", GENERIC_DENIAL),
      text: unknown,
      href: keptHref,
    },
    {
      // A job that created its Agent and then failed after its retries did not stop, even
      // though that Agent is kept.
      job: {
        agentId: kept.id,
        error: {
          code: "PROVISIONING_DEPENDENCY_UNAVAILABLE",
          message: PROVISIONING_NOT_COMPLETED,
        },
      },
      text: `${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`,
      href: null,
    },
  ];
  let current = cases[0]!;
  // Create admits each job before handoff, and its first read already finds it ended: a job seen
  // past handoff while still running opens its Agent instead (see the handoff test below), so
  // the form explains only an ending it observed before then.
  await routeProvisioningJob(page, fixture, work, () => work.job("failed", current.job));
  await page.route(`**/namespaces/${namespace.id}/agents/${kept.id}`, (route) =>
    current.read
      ? route.fulfill({
          status: current.read.status,
          contentType: "application/json",
          body: JSON.stringify({ error: current.read.error, meta }),
        })
      : route.fallback(),
  );

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Stopped first deployment");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const create = page.getByRole("button", { name: "Create Agent" });
  const requests = apiRequests(page, fixture.origin);
  for (const [index, c] of cases.entries()) {
    current = c;
    requests.length = 0;
    // Each submit polls the job once.
    await runProvisioningPolls(page, () => create.click(), work.url, index + 1);
    const feedback = page.locator("#create-agent-form ~ p[role=alert]").filter({ hasText: /\S/ });
    await feedback.waitFor();
    assert.ok((await feedback.innerText()).includes(c.text));
    if (c.text === superseded) {
      assert.equal(await feedback.innerText(), superseded);
      await assertNotErrorColour(feedback.locator(":scope > .provisioning-neutral"));
      assert.equal(await feedback.getByRole("link").count(), 0);
      assert.equal(await feedback.evaluate((node) => node === document.activeElement), true);
      assert.equal(
        await page.getByRole("button", { name: "Retry provisioning request" }).isVisible(),
        false,
      );
      assert.equal(await page.getByText("Provisioning failed.", { exact: true }).count(), 0);
      assert.equal(new URL(page.url()).pathname, "/console/agents/new");
      assert.deepEqual(
        requests
          .filter(
            ({ method, path }) =>
              method === "POST" && path.startsWith(`/namespaces/${namespace.id}/agents/provision`),
          )
          .map(({ path }) => path),
        [`/namespaces/${namespace.id}/agents/provision`],
      );
    } else if (c.stopped) {
      assert.ok(c.stoppedHeading);
      await page.getByText(c.stoppedHeading, { exact: true }).waitFor();
      assert.equal(
        await page.getByText(/Provisioning failed|Create a new Agent|correct the cause/i).count(),
        0,
      );
      await assertNotErrorColour(feedback.locator(":scope > .provisioning-neutral"));
      assert.equal(
        await page.getByRole("button", { name: "Retry provisioning request" }).isVisible(),
        false,
      );
    } else {
      await waitForProvisioningFailure(page);
      assert.equal(await feedback.locator(".provisioning-neutral").count(), 0);
    }
    const open = page.getByRole("link", { name: c.link ?? "Open Agent", exact: true });
    if (c.href) {
      assert.equal(await open.getAttribute("href"), c.href);
    } else {
      assert.equal(await open.count(), 0);
    }
  }

  // The kept Agent's page has nothing failed to show: it simply has no deployment yet.
  await page.goto(new URL(keptHref, fixture.origin).href);
  await page.getByRole("heading", { name: "Kept Agent" }).waitFor();
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("No readable deployments.", { exact: true }).waitFor();
  assert.equal(await summary.getByText(/failed/i).count(), 0);
});

// The worker assigns the initial revision at handoff. Later changes or omissions contradict
// the job the form has already seen, even when they carry a recognized supersession code.
test("Dedicated Agent creation keeps the first revision observed after admission", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  for (const outcome of ["matched", "changed", "omitted"] as const) {
    const namespace = await fixture.createNamespace(`First revision ${outcome}`, { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Versioned Agent", nativeValues("v1"));
    const revision = await fixture.deployAgent(namespace.id, agent.id);
    const work = provisioningJob(namespace.id, "work_revision");
    const { page } = await newPage(t, fixture);
    await routeDedicatedProvisioning(page, fixture, namespace);
    // A refused deployment keeps the form following the job past handoff.
    await page.route(
      `**/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`,
      (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    );
    const handoff = {
      agentId: agent.id,
      configurationId: agent.configurationId,
      revisionId: revision.id,
      phase: "handoff",
    };
    const observations = [
      work.job("running", { configurationId: agent.configurationId }),
      work.job("running", handoff),
      work.job("failed", {
        ...handoff,
        revisionId:
          outcome === "matched"
            ? revision.id
            : outcome === "changed"
              ? `rev_${randomUUID()}`
              : undefined,
        error: { code: "REVISION_SUPERSEDED", message: "Deployment was superseded." },
      }),
    ];
    const served = await routeProvisioningJob(page, fixture, work, (index) => {
      const observation = observations[index];
      assert.ok(observation, "unexpected additional provisioning poll");
      return observation;
    });
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.locator("#create-agent-form").waitFor();
    await page.getByLabel("Agent name").fill("Observe handoff");
    await enterManualModel(page, "test-model-key");
    const requests = apiRequests(page, fixture.origin);
    await runProvisioningPolls(
      page,
      () => page.getByRole("button", { name: "Create Agent" }).click(),
      work.url,
      observations.length,
    );
    const matches = outcome === "matched";
    const alert = page.getByRole("alert").filter({
      hasText: matches
        ? "A newer deployment took over before this one was ready."
        : "Outcome unknown after provisioning admission",
    });
    await alert.waitFor();
    assert.equal(await alert.getByRole("link").count(), 0);
    assert.equal(
      await page.getByRole("button", { name: "Retry provisioning request" }).isVisible(),
      !matches,
    );
    assert.equal(served.reads, observations.length);
    assert.deepEqual(
      requests
        .filter(({ method, path }) => method === "POST" && path.includes("/agents/provision"))
        .map(({ path }) => path),
      [`/namespaces/${namespace.id}/agents/provision`],
    );
    await page.close();
  }
});

// At handoff the job has created its Agent and admitted the first revision, and only waits for
// that deployment. Create Agent opens the Agent's Deployment tab then, where the deployment's
// waits, Stop and recovery show, instead of holding the form until the deployment ends (plan 35:
// "progress switches to the exact ordinary deployment view"). It stops polling the job.
test("Dedicated Agent creation opens the Agent's deployment at handoff", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Open at handoff", { ready: true });
  // A real Agent and revision, so the page it opens can read them through the API.
  const agent = await fixture.createAgent(namespace.id, "Handed off Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const work = provisioningJob(namespace.id, "work_handoff");
  const viewport = { width: 390, height: 844 };
  const { page } = await newPage(t, fixture, { context: { viewport } });
  await routeDedicatedProvisioning(page, fixture, namespace);
  const handoff = {
    agentId: agent.id,
    configurationId: agent.configurationId,
    revisionId: revision.id,
    phase: "handoff",
  };
  // The job creates its Configuration, then hands off its first deployment, which still runs.
  const observations = [
    work.job("running", { configurationId: agent.configurationId }),
    work.job("running", handoff),
  ];
  const served = await routeProvisioningJob(page, fixture, work, (index) => {
    const observation = observations[index];
    assert.ok(observation, "Create polled the job after it handed off");
    return observation;
  });
  // A first deployment this caller may read, waiting on a full Pod quota; the test API has
  // no Compute and would answer 503, which the form treats as "ask again at the next poll".
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`;
  let deploymentReadError: 403 | 503 | undefined;
  await page.route(`**${deploymentPath}`, (route) => {
    if (deploymentReadError === 403) {
      return route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL));
    }
    if (deploymentReadError === 503) {
      return route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable."));
    }
    return route.fulfill({
      json: {
        data: {
          deploymentId: revision.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: "queued",
          error: null,
          warnings: [],
          // A wait the operator must act on, which the Deployment tab must show them.
          progress: {
            lastAttempt: {
              at: new Date().toISOString(),
              code: "NAMESPACE_POD_QUOTA_EXCEEDED",
              message: POD_QUOTA_FULL,
            },
            nextAttemptAt: new Date().toISOString(),
          },
        },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
      },
    });
  });
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Handed off Agent");
  await enterManualModel(page, "test-model-key");
  await runProvisioningPolls(
    page,
    () => page.getByRole("button", { name: "Create Agent" }).click(),
    work.url,
    observations.length,
  );
  await page.waitForURL((location) => location.pathname === `/console/agents/${agent.id}`);
  const location = new URL(page.url());
  assert.equal(location.searchParams.get("revision"), revision.id);
  assert.equal(location.searchParams.get("tab"), "deployment");
  await page.getByRole("heading", { name: "Handed off Agent" }).waitFor();
  await page.getByRole("tab", { name: "Deployment", selected: true }).waitFor();
  const deployment = page
    .getByRole("region", { name: "Agent state at a glance", exact: true })
    .getByText("Latest visible deployment", { exact: true })
    .locator("..");
  const quota = deployment.getByText(POD_QUOTA_FULL, { exact: true });
  await quota.waitFor();
  await deployment.getByText("v1", { exact: true }).waitFor();
  // The operator can read the entire remedy on arrival at phone width.
  const bounds = await quota.boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height);
  assert.equal(await quota.getAttribute("data-tone"), null);
  const activity = page.getByRole("region", { name: "Deployment activity", exact: true });
  const details = activity.locator("details");
  await details.waitFor();
  const disclosure = details.getByText("Deployment details", { exact: true });
  if ((await details.getAttribute("open")) !== null) {
    await disclosure.click();
  }
  // Folding the details leaves the summary as the only visible copy of the wait.
  await quota.waitFor();
  assert.equal(await activity.getByText(POD_QUOTA_FULL).filter({ visible: true }).count(), 0);
  await waitForIdleFetches(page);

  // An unavailable status keeps a marked last-known wait. A refusal clears it.
  for (const status of [503, 403] as const) {
    deploymentReadError = status;
    const [response] = await Promise.all([
      page.waitForResponse(
        (reply) => reply.request().method() === "GET" && reply.url().endsWith(deploymentPath),
      ),
      page.clock.runFor(DEPLOYMENT_POLL_MS),
    ]);
    assert.equal(response.status(), status);
    if (status === 503) {
      await deployment
        .getByText(`Update delayed. Last recorded: ${POD_QUOTA_FULL}`, { exact: true })
        .waitFor();
      assert.equal(await details.getAttribute("open"), null);
    }
  }
  await waitForIdleFetches(page);
  await deployment
    .getByText("Recorded deployment status could not be read.", { exact: true })
    .waitFor();
  assert.equal(await deployment.getByText(POD_QUOTA_FULL).count(), 0);
  assert.equal(await activity.getByText(POD_QUOTA_FULL).count(), 0);
  // The Agent page follows its deployment throughout, using no more job reads.
  assert.equal(served.reads, observations.length);
  assert.equal(await settledFetches(page, work.url), observations.length);
});

// While the form still follows the job, it shows the wait the job names (a full Pod quota) when
// the deployment read is only unavailable, so the operator can act on it; a refused read keeps
// the line generic, since the details belong to a deployment this caller may not read.
for (const mode of ["unavailable", "refused"] as const) {
  test(`Create names the job's quota wait when the first deployment read is ${mode}`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace(`Quota ${mode}`, { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Quota Agent", nativeValues("v1"));
    const revision = await fixture.deployAgent(namespace.id, agent.id);
    const work = provisioningJob(namespace.id, `work_quota_${mode}`);
    const { page } = await newPage(t, fixture);
    await routeDedicatedProvisioning(page, fixture, namespace);
    const handoff = {
      agentId: agent.id,
      configurationId: agent.configurationId,
      revisionId: revision.id,
      phase: "handoff",
    };
    const quota = {
      ...handoff,
      progress: {
        lastAttempt: {
          at: work.updatedAt,
          code: "NAMESPACE_POD_QUOTA_EXCEEDED",
          message: POD_QUOTA_FULL,
        },
        nextAttemptAt: work.updatedAt,
      },
    };
    const observations = [
      work.job("running", quota),
      work.job("running", quota),
      work.job("failed", handoff),
    ];
    const served = await routeProvisioningJob(page, fixture, work, observations);
    await page.route(
      `**/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`,
      (route) =>
        route.fulfill(
          mode === "refused"
            ? apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)
            : apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable."),
        ),
    );
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.locator("#create-agent-form").waitFor();
    await page.getByLabel("Agent name").fill("Quota Agent");
    await enterManualModel(page, "test-model-key");
    // Drive the polls by hand so the wait is asserted while the job still runs: the failure
    // that ends the job replaces the note with its own reason. The admission answer arrives
    // before the clock moves, so the loop's first one-second poll exists to fire.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
    const admitted = page.waitForResponse(
      (reply) =>
        reply.request().method() === "POST" &&
        new URL(reply.url()).pathname === `/namespaces/${namespace.id}/agents/provision`,
    );
    await page.getByRole("button", { name: "Create Agent" }).click();
    assert.equal((await admitted).status(), 202);
    await page.clock.runFor(1_000);
    await waitForIdleFetches(page);
    const note = page.locator(".provisioning-progress .provisioning-reason");
    // The sticky line keeps the checkpoint; the note beside it carries the actionable wait,
    // or the refusal's explanation. The saved-resource line stays empty: nothing was saved.
    const expectedNote =
      mode === "refused" ? "Deployment details are unavailable." : POD_QUOTA_FULL;
    await note.filter({ hasText: expectedNote }).waitFor();
    assert.equal(
      await page.locator(".provisioning-phase").textContent(),
      "First deployment handed off.",
    );
    assert.equal(await page.locator("#create-agent-form ~ p[role=status]").textContent(), "");
    // The remaining polls: the second quota read, then the failure that ends the job. The
    // clock stays under this test's control; runProvisioningPolls would reinstall it.
    await page.clock.runFor(1_000);
    await waitForIdleFetches(page);
    await page.clock.runFor(1_000);
    await waitForIdleFetches(page);
    await page.clock.resume();
    await waitForProvisioningFailure(page);
    assert.equal(served.reads, observations.length);
    assert.equal(new URL(page.url()).pathname, "/console/agents/new");
  });
}

// A revision read Restriction can refuse the first deployment to a caller its provisioning job
// still answers (tests/integration/postgres-agent-provisioning.test.ts). That caller would find
// nothing on the Deployment tab, so the form keeps following the job, asks once whether the
// deployment is readable, and completes on the form when the job succeeds: the deployment opens
// only after a read this caller could make, so the line offers the Agent's page instead.
test("Dedicated Agent creation keeps following the job when the first deployment is unreadable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Unreadable handoff", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Restricted Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const work = provisioningJob(namespace.id, "work_restricted");
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const handoff = {
    agentId: agent.id,
    configurationId: agent.configurationId,
    revisionId: revision.id,
    phase: "handoff",
  };
  const observations = [
    work.job("running", { configurationId: agent.configurationId }),
    work.job("running", handoff),
    work.job("running", handoff),
    work.job("succeeded", handoff),
  ];
  const served = await routeProvisioningJob(page, fixture, work, (index) => {
    const observation = observations[index];
    assert.ok(observation, "Create polled the job after it ended");
    return observation;
  });
  // The deployment is refused to this caller, as the Restriction refuses it.
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`;
  // Reads the form makes; the Agent page it opens reads the deployment again on its own.
  let formDeploymentReads = 0;
  await page.route(`**${deploymentPath}`, (route) => {
    if (new URL(page.url()).pathname === "/console/agents/new") {
      formDeploymentReads += 1;
    }
    return route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL));
  });
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Restricted Agent");
  await enterManualModel(page, "test-model-key");
  await runProvisioningPolls(
    page,
    () => page.getByRole("button", { name: "Create Agent" }).click(),
    work.url,
    observations.length,
  );
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  // The refusal keeps the reader on the form: the completed line offers the Agent's page
  // instead of the form forcing it open, and the reader chooses to open it.
  assert.equal(new URL(page.url()).pathname, "/console/agents/new");
  await page.getByText("Agent ready.", { exact: true }).waitFor();
  const offer = page.getByRole("link", { name: "Open Agent" });
  await offer.waitFor();
  // The completed form is terminal: the Agent exists, so editing and resubmitting would only
  // replay the finished request under the same ID. Name and Create Agent stay locked, and no
  // second provisioning POST leaves the page.
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  assert.equal(await create.isDisabled(), true);
  // Even a programmatic submit cannot replay the request: the handler's guard stops it.
  await page.evaluate(() => {
    globalThis.document
      .querySelector("#create-agent-form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await waitForIdleFetches(page);
  assert.equal(served.submitted, 1);
  await offer.click();
  await page.waitForURL((location) => location.pathname === `/console/agents/${agent.id}`);
  const location = new URL(page.url());
  assert.equal(location.searchParams.get("revision"), revision.id);
  assert.equal(location.searchParams.get("tab"), "configuration");
  assert.equal(served.reads, observations.length);
  // The form asked once; the refusal settled it for the rest of the job.
  assert.equal(formDeploymentReads, 1);
});

// The readability check is optional. Even a response whose headers arrived and whose body
// stalls gets only the time until the next job read (as 56ee73f8 kept for the form's earlier
// deployment read), so a job that ends meanwhile is seen at its one-second poll, not after the
// API client's 15-second timeout.
for (const leave of [false, true]) {
  const name = leave
    ? "Leaving Create Agent while the first deployment read stalls stops following the job"
    : "Create reads the job at the next poll while the first deployment read stalls";
  test(name, async (t) => {
    const deploymentReads = { started: Promise.withResolvers<void>(), path: "" };
    const fixture = await createConsoleAppFixture(t, {
      async onSend(request: { url: string }, reply: StalledReply, payload: unknown) {
        if (!deploymentReads.path || !request.url.endsWith(deploymentReads.path)) {
          return payload;
        }
        reply.hijack();
        reply.raw.writeHead(200, { "content-type": "application/json" });
        reply.raw.write('{"data":', () => deploymentReads.started.resolve());
      },
    });
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Stalled handoff", { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Stalled Agent", nativeValues("v1"));
    const revision = await fixture.deployAgent(namespace.id, agent.id);
    deploymentReads.path = `/agents/${agent.id}/deployments/${revision.id}`;
    const work = provisioningJob(namespace.id, "work_stalled_probe");
    const { page } = await newPage(t, fixture);
    await routeDedicatedProvisioning(page, fixture, namespace);
    const handoff = {
      agentId: agent.id,
      configurationId: agent.configurationId,
      revisionId: revision.id,
      phase: "handoff",
    };
    const observations = [work.job("running", handoff), work.job("succeeded", handoff)];
    const served = await routeProvisioningJob(page, fixture, work, (index) => {
      const observation = observations[index];
      assert.ok(observation, "Create polled the job after it ended");
      return observation;
    });
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.locator("#create-agent-form").waitFor();
    await page.getByLabel("Agent name").fill("Stalled Agent");
    await enterManualModel(page, "test-model-key");
    await trackSettledFetches(page);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
    const admitted = page.waitForResponse(
      (candidate) =>
        candidate.request().method() === "POST" &&
        new URL(candidate.url()).pathname === `/namespaces/${namespace.id}/agents/provision`,
    );
    await page.getByRole("button", { name: "Create Agent" }).click();
    assert.equal((await admitted).status(), 202);
    // Admission answered queued. The next poll reads the handoff and starts the deployment read;
    // the browser must receive its 200 headers before the clock moves again, so the check is
    // cancelled with its body open, not before it was answered.
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.url().endsWith(deploymentReads.path), {
        timeout: 5_000,
      }),
      page.clock.runFor(1_000),
    ]);
    assert.equal(response.status(), 200);
    await within(deploymentReads.started.promise, "the stalled deployment read to start");
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (request) => request === response.request(),
      timeout: 5_000,
    });
    if (leave) {
      await page.getByRole("link", { name: "Agents", exact: true }).click();
      await cancelled;
      await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
      await page.clock.runFor(2_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The departed view neither reads the old job again nor opens its Agent.
      assert.equal(served.reads, 1);
      assert.equal(new URL(page.url()).pathname, "/console/agents");
      return;
    }
    // Hold the terminal job read until the deployment read is cancelled, so navigation to the
    // Agent cannot be what cancels it.
    await page.route(`**${work.url}`, async (route) => {
      await cancelled;
      await route.fallback();
    });
    await Promise.all([
      page.waitForRequest((request) => request.url().endsWith(work.url), { timeout: 5_000 }),
      page.clock.runFor(1_000),
    ]);
    await page.waitForURL((location) => location.pathname === `/console/agents/${agent.id}`);
    assert.equal(new URL(page.url()).searchParams.get("tab"), "configuration");
    assert.equal(served.reads, observations.length);
  });
}

type StalledReply = {
  hijack(): void;
  raw: {
    writeHead(status: number, headers: Record<string, string>): void;
    write(chunk: string, callback: () => void): void;
  };
};

test("Create preserves the admitted version when the operator resends the same provisioning request", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  for (const outcome of ["matched", "changed", "omitted"] as const) {
    await t.test(outcome, async () => {
      const namespace = await fixture.createNamespace(`Resend ${outcome}`, { ready: true });
      const versioned = async (name: string) => {
        const agent = await fixture.createAgent(namespace.id, name, nativeValues("v1"));
        const revision = await fixture.deployAgent(namespace.id, agent.id);
        return {
          agentId: agent.id,
          configurationId: agent.configurationId,
          revisionId: revision.id,
        };
      };
      const first = await versioned("First deployment");
      const next = await versioned("Next deployment");
      assert.notEqual(next.revisionId, first.revisionId);
      const { page } = await newPage(t, fixture);
      await routeDedicatedProvisioning(page, fixture, namespace);
      const root = `/namespaces/${namespace.id}/agents/provision`;
      const jobUrl = `${root}/work_first`;
      const retryUrl = `${jobUrl}/retry`;
      const bodies: ProvisionAgentBody[] = [];
      const error = { code: "REVISION_SUPERSEDED", message: "Deployment was superseded." };
      await page.route(`**${root}`, (route) => {
        const body: ProvisionAgentBody = route.request().postDataJSON();
        bodies.push(body);
        const fresh = bodies.length === 3;
        const workId = fresh ? "work_next" : "work_first";
        const resource = fresh ? next : first;
        const terminal = bodies.length > 1;
        const provisioning: ProvisioningStatus = {
          requestId: body.requestId,
          workId,
          url: `${root}/${workId}`,
          phase: "handoff",
          status: terminal ? "failed" : "running",
          attemptCount: 1,
          updatedAt: new Date().toISOString(),
          agentId: resource.agentId,
          configurationId: resource.configurationId,
          ...(terminal && { error }),
          ...(!terminal || fresh || outcome === "matched"
            ? { revisionId: resource.revisionId }
            : outcome === "changed"
              ? { revisionId: next.revisionId }
              : {}),
        };
        return route.fulfill({
          status: 202,
          json: { data: { provisioning }, meta: { requestId: `req_${randomUUID()}` } },
        });
      });
      // The first deployment is refused to this caller, so the form keeps following the job it
      // admitted and the guard that pins its first revision across a resend stays in play.
      await page.route(
        `**/namespaces/${namespace.id}/agents/${first.agentId}/deployments/${first.revisionId}`,
        (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
      );
      await page.route(`**${jobUrl}`, (route) =>
        route.fulfill(
          apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Provisioning status unavailable."),
        ),
      );
      await page.route(`**${retryUrl}`, (route) =>
        route.fulfill(
          apiErrorResponse(
            409,
            "RESOURCE_CONFLICT",
            "Provisioning cannot retry after cancellation or deployment handoff.",
          ),
        ),
      );
      await trackSettledFetches(page);
      await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
      await page.locator("#create-agent-form").waitFor();
      const name = page.getByLabel("Agent name");
      await name.fill("Recover first deployment");
      await enterManualModel(page, "test-model-key");
      const requests = apiRequests(page, fixture.origin);
      const create = page.getByRole("button", { name: "Create Agent" });
      const retry = page.getByRole("button", { name: "Retry provisioning request" });
      const alert = page.getByRole("alert");
      const takeover = "A newer deployment took over before this one was ready.";
      const unknown = "Outcome unknown after provisioning admission.";
      const responseAt = (path: string) =>
        page.waitForResponse((r) => r.url() === fixture.origin + path);
      const admitted = responseAt(root);
      const interrupted = responseAt(jobUrl);
      await runProvisioningPolls(page, () => create.click(), jobUrl, 1);
      const acceptedResponse = await admitted;
      assert.equal(acceptedResponse.status(), 202);
      const accepted: ProvisioningStatus = (await acceptedResponse.json()).data.provisioning;
      assert.equal(accepted.agentId, first.agentId);
      assert.equal(accepted.revisionId, first.revisionId);
      assert.equal((await interrupted).status(), 503);
      await alert.filter({ hasText: unknown }).waitFor();
      const refused = responseAt(retryUrl);
      await retry.click();
      assert.equal((await refused).status(), 409);
      await alert
        .filter({ hasText: "Select Create Agent to resend the same request ID" })
        .waitFor();
      assert.equal(await name.isDisabled(), true);
      assert.equal(await retry.isVisible(), false);
      const resent = responseAt(root);
      await create.click();
      const response = await resent;
      assert.equal(response.status(), 202);
      assert.deepEqual(admission(bodies, 2), admission(bodies, 1));
      const observed: ProvisioningStatus = (await response.json()).data.provisioning;
      assert.equal(observed.requestId, admission(bodies, 1).requestId);
      assert.equal(observed.url, jobUrl);
      assert.equal(observed.agentId, first.agentId);
      assert.equal(observed.error?.code, "REVISION_SUPERSEDED");
      assert.equal(
        observed.revisionId,
        outcome === "matched"
          ? first.revisionId
          : outcome === "changed"
            ? next.revisionId
            : undefined,
      );
      const matches = outcome === "matched";
      const result = alert.filter({
        hasText: /A newer deployment took over|Outcome unknown after provisioning admission/,
      });
      await result.waitFor();
      assert.ok((await result.innerText()).startsWith(matches ? takeover : unknown));
      assert.equal(await result.getByRole("link").count(), 0);
      assert.equal(await retry.isVisible(), !matches);
      const location = new URL(page.url());
      assert.equal(location.pathname, "/console/agents/new");
      assert.equal(location.searchParams.get("namespace"), namespace.id);
      assert.equal(await result.evaluate((node) => node === document.activeElement), true);
      await page.clock.runFor(1_100);
      await waitForIdleFetches(page);
      const writePaths = () =>
        nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]);
      const writes = [
        ["POST", root],
        ["POST", retryUrl],
        ["POST", root],
      ];
      assert.deepEqual(writePaths(), writes);
      assert.equal(pathRequests(requests, "GET", jobUrl).length, 1);
      if (matches) {
        // A new ID and edited plan on the same form must accept their own first version.
        await name.fill("Recover next deployment");
        const freshResponse = responseAt(root);
        await create.click();
        const fresh = await freshResponse;
        assert.equal(fresh.status(), 202);
        const replacement: ProvisioningStatus = (await fresh.json()).data.provisioning;
        assert.notEqual(replacement.requestId, observed.requestId);
        assert.equal(replacement.requestId, admission(bodies, 3).requestId);
        assert.equal(admission(bodies, 3).name, "Recover next deployment");
        assert.deepEqual(admission(bodies, 3).harnessAuth, admission(bodies, 1).harnessAuth);
        assert.equal(replacement.url, `${root}/work_next`);
        assert.equal(replacement.agentId, next.agentId);
        assert.equal(replacement.revisionId, next.revisionId);
        await alert.filter({ hasText: takeover }).waitFor();
        assert.equal(await retry.isVisible(), false);
        assert.deepEqual(writePaths(), [...writes, ["POST", root]]);
      }
      await page.close();
    });
  }
});

// Create rereads the provisioning job every second, and a started job goes back to queued
// between worker retries. The sticky line keeps one message once the job has started: its
// checkpoint only moves forward, so a queued retry repaints nothing (finding 1424: the line
// flipped between "Provisioning Agent…" and "Provisioning queued…" and was rewritten on
// every read).
test("Dedicated Agent creation keeps one provisioning label while the job retries", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision label", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const work = provisioningJob(namespace.id, "work_label");
  const { url, job, failed } = work;
  // The worker starts the job, waits to retry it, then retries it twice before it fails.
  const reads = [job("running"), job("queued"), job("running"), job("running"), failed()];
  const served = await routeProvisioningJob(page, fixture, work, reads);

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Provision label");
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await createModelCredentialSecret(page, "model-secret-value");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  await recordMeterPaints(page);
  await runProvisioningPolls(
    page,
    () => page.getByRole("button", { name: "Create Agent" }).click(),
    url,
    reads.length,
  );
  await waitForProvisioningFailure(page);
  assert.equal(served.reads, reads.length);
  // One message across the retries: the record holds one paint per confirmed checkpoint, the
  // queued retry repaints nothing, and the terminal heading names the checkpoint once.
  const paints = await page.evaluate(() => globalThis.statusPaints);
  assert.deepEqual(
    paints.map((paint) => paint.phase),
    [
      "Waiting for the controller worker…",
      "Configuration and Agent created.",
      "Agent provisioning failed after Configuration and Agent created.",
    ],
  );
  // The saved-resource line stayed empty for the whole run: nothing was saved.
  assert.equal(await page.locator("#create-agent-form ~ p[role=status]").textContent(), "");
});

test("Agent creation rejects non-object native Configuration JSON before Configuration or Agent writes", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Invalid JSON", { ready: true });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  requests.length = 0;

  await enterManualModel(page, "unused-invalid-config-key", "gpt-4.1");
  await page.getByLabel("Agent name").fill("Broken Agent");
  await openAdvancedSettings(page);
  const json = page.getByLabel("Configuration JSON");
  const jsonError = page.locator("#configuration-json-error");
  await json.fill("[]");
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Create Agent" }).click();

  // One persistent message under the field, linked to it; no browser bubble (finding 1903).
  await jsonError
    .getByText("Enter a valid JSON object, not an array or a single value.", { exact: true })
    .waitFor();
  assert.equal(await json.evaluate((node: HTMLTextAreaElement) => node.validationMessage), "");
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  assert.match((await json.getAttribute("aria-describedby")) ?? "", /\bconfiguration-json-error\b/);
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "configuration-json",
  );
  assert.equal(await json.isVisible(), true);

  // Editing clears the message; a parse error names its line and column.
  await json.fill('{\n  "model": 1,\n}');
  assert.equal(await jsonError.isHidden(), true);
  assert.equal(await json.getAttribute("aria-invalid"), null);
  assert.doesNotMatch(
    (await json.getAttribute("aria-describedby")) ?? "",
    /\bconfiguration-json-error\b/,
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  await jsonError
    .getByText("Invalid JSON at line 3, column 1. Enter a valid JSON object.", { exact: true })
    .waitFor();
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "configuration-json",
  );
  assert.equal(secretPostRequests(requests, namespace.id).length, 1);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
});

test("Agent creation offers mainline Anthropic models before credentials and saves an explicit selection", async (t) => {
  const audit = new InMemoryAuditSink();
  const state = new InMemoryPlatformState({ auditSink: audit });
  const secretDriver = createTestSecretDriver();
  const fixture = await createConsoleAppFixture(t, {
    state,
    secretDriver,
    backendSummaries: undefined,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Anthropic authoring", { ready: true });
  const discardedPat = await fixture.createSecret(
    namespace.id,
    "Discarded Codex PAT",
    "at-discarded-codex-pat",
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  await selectSecret(page, "Service account token Secret", discardedPat);
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  assert.deepEqual(
    await page
      .getByLabel("Harness", { exact: true })
      .locator("option:not([disabled])")
      .evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value)),
    ["openclaw"],
  );
  const apiKeySecret = page.getByLabel("API key Secret", { exact: true });
  await apiKeySecret.waitFor();
  assert.equal(await apiKeySecret.inputValue(), "");
  assert.equal(await page.getByRole("link", { name: "OpenAI admin", exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "embedded");
  assert.equal(
    await page.getByLabel("Authentication method", { exact: true }).inputValue(),
    "api_key",
  );
  const authMethod = page.getByLabel("Authentication method", { exact: true });
  await waitForEnabled(authMethod);
  assert.deepEqual(
    await authMethod
      .locator("option:not([disabled])")
      .evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value)),
    ["api_key"],
  );
  await authMethod.selectOption("api_key");
  assert.equal(await apiKeySecret.inputValue(), "");
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  assert.equal(await page.getByLabel("Authentication source").count(), 0);
  assert.equal(await page.getByLabel("Model", { exact: true }).isVisible(), true);
  assert.equal(await page.getByLabel("Model ID", { exact: true }).isVisible(), false);
  assert.equal(
    JSON.parse(await page.getByLabel("Configuration JSON").inputValue()).agents?.defaults?.model,
    undefined,
  );
  const choice = page.getByLabel("Model", { exact: true });
  assert.deepEqual(
    (await optionValues(choice)).map(({ value }) => value),
    [
      "",
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-mythos-5-1",
      "claude-opus-5",
      "claude-fable-5",
      "claude-mythos-5",
      "claude-sonnet-5",
      "claude-haiku-4-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5-20251101",
      "claude-sonnet-4-6",
      "claude-sonnet-4-5-20250929",
      "claude-mythos-preview",
    ],
  );
  assert.equal(await choice.inputValue(), "");
  await choice.selectOption("claude-fable-5-1");
  const selectedConfiguration = await page.getByLabel("Configuration JSON").inputValue();
  await page.getByLabel("Agent name").fill("Anthropic Agent");
  const credentialSecret = await createModelCredentialSecret(page, "test-anthropic-api-key");
  assert.ok(credentialSecret, "Expected the created model credential Secret");
  assert.equal(await choice.inputValue(), "claude-fable-5-1");
  assert.equal(await page.getByLabel("Configuration JSON").inputValue(), selectedConfiguration);
  assert.deepEqual(
    secretPostRequests(requests, namespace.id).map((request) => request.body),
    [{ name: "Anthropic Agent model credential", value: "test-anthropic-api-key" }],
  );
  assert.equal(secretDriver.calls.filter((call) => call.operation === "create").length, 2);
  assert.equal(JSON.stringify(audit.events).includes("test-anthropic-api-key"), false);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`).length,
    0,
  );
  const agent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  assert.equal(agent.executionMode, "embedded");
  assert.equal(agent.backendId, null);
  assert.deepEqual(agent.harnessAuth, { method: "api_key", source: credentialSecret.ref });
  const configuration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(configuration.data.values.agents.defaults.model, "anthropic/claude-fable-5-1");
  assert.deepEqual(configuration.data.values.models.providers.anthropic, {
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    models: [{ id: "claude-fable-5-1", name: "claude-fable-5-1" }],
  });
  assert.equal(
    configuration.data.values.agents.defaults.models["anthropic/claude-fable-5-1"].agentRuntime.id,
    "openclaw",
  );
  assert.equal(pathRequests(requests, "GET", "/backends").length, 0);
  assert.equal(
    pathRequests(requests, "GET", `/namespaces/${namespace.id}/service-accounts`).length,
    0,
  );
  assert.equal(JSON.stringify(configuration.data).includes("test-anthropic-api-key"), false);
});

test("Static model selection survives credential edits and resets for provider or authentication changes", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Static model choices", { ready: true });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  const key = page.getByLabel("API key Secret", { exact: true });
  const choice = page.getByLabel("Model", { exact: true });
  const configuration = page.getByLabel("Configuration JSON");
  assert.equal(await key.inputValue(), "");
  assert.equal(await choice.isVisible(), true);
  assert.equal(await choice.isEnabled(), true);
  assert.deepEqual(
    (await optionValues(choice)).map(({ value }) => value),
    [
      "",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ],
  );
  assert.equal(await choice.locator('option[value=""]').textContent(), "Choose a model");
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  await choice.selectOption("gpt-6.1-sol");
  const selectedConfiguration = await configuration.inputValue();
  assert.equal(JSON.parse(selectedConfiguration).agents.defaults.model, "codex/gpt-6.1-sol");
  for (const credential of ["first-openai-key", "replacement-openai-key"]) {
    await page.getByLabel("Agent name").fill(`Static model ${credential}`);
    await createModelCredentialSecret(page, credential);
    assert.equal(await choice.inputValue(), "gpt-6.1-sol");
    assert.equal(await configuration.inputValue(), selectedConfiguration);
  }

  // Switching compatible harnesses changes the native transport without clearing the model.
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  assert.equal(await choice.inputValue(), "gpt-6.1-sol");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "openai/gpt-6.1-sol",
  );
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  assert.equal(await choice.inputValue(), "gpt-6.1-sol");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-6.1-sol",
  );

  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  const patSecret = page.getByLabel("Service account token Secret", { exact: true });
  assert.equal(await patSecret.inputValue(), "");
  assert.equal(await choice.isVisible(), true);
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);
  await choice.selectOption("gpt-5.6-terra");
  await page.getByLabel("Agent name").fill("Static model service account token");
  await createModelCredentialSecret(page, "at-static-model-token");
  assert.equal(await choice.inputValue(), "gpt-5.6-terra");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-5.6-terra",
  );
  await page.getByLabel("Authentication method", { exact: true }).selectOption("api_key");
  assert.equal(await key.inputValue(), "");
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);

  await choice.selectOption("gpt-5.6-luna");
  await page.getByLabel("Agent name").fill("Static model discarded OpenAI key");
  await createModelCredentialSecret(page, "discarded-openai-key");
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  assert.equal(await key.inputValue(), "");
  assert.equal(await choice.isVisible(), true);
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);
  await choice.selectOption("claude-opus-5-5");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "anthropic/claude-opus-5-5",
  );
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);
  await choice.selectOption("gpt-5.6-luna");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-5.6-luna",
  );
  assert.deepEqual(
    secretPostRequests(requests, namespace.id).map(({ body }) => (body as CreateSecretBody).value),
    ["first-openai-key", "replacement-openai-key", "at-static-model-token", "discarded-openai-key"],
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`).length,
    0,
  );
});

// Exercise the real draft editor without submitting or providing model credentials.
for (const width of [1440, 390]) {
  test(`Create preserves invalid plugins.allow through model changes at ${width}px`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Model JSON correction");
    const { page } = await newPage(t, fixture, {
      context: { viewport: { width, height: 844 } },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    const requests = apiRequests(page, fixture.origin);
    await page.locator("#create-agent-form").waitFor();
    const name = page.getByLabel("Agent name", { exact: true });
    const draftName = "Model JSON correction Agent";
    await name.pressSequentially(draftName);
    await openAdvancedSettings(page);
    const configuration = page.getByLabel("Configuration JSON", { exact: true });
    const choice = page.getByLabel("Model", { exact: true });
    const manual = page.getByLabel("Model ID", { exact: true });
    const chooseList = page.getByRole("button", {
      name: "Choose a model from the list",
      exact: true,
    });
    const template = await configuration.inputValue();

    const reset = page.getByRole("button", { name: "Reset template", exact: true });
    const resetTemplate = async (decision: "dismiss" | "accept") => {
      const confirmation = page.waitForEvent("dialog").then(async (dialog) => {
        const prompt = [dialog.type(), dialog.message()];
        await dialog[decision]();
        assert.deepEqual(prompt, ["confirm", "Discard your edited launch settings?"]);
      });
      await Promise.all([confirmation, reset.press("Space")]);
    };
    const assertReplacedDraft = async (expected: string) => {
      for (const key of ["ControlOrMeta+z", "ControlOrMeta+Shift+z"]) {
        await page.keyboard.press(key);
        assert.equal(await configuration.inputValue(), expected, `${key} must keep the new draft`);
        assert.equal(await name.inputValue(), draftName, `${key} must preserve the Agent name`);
        assert.equal(
          await configuration.evaluate((input) => input.ownerDocument.activeElement === input),
          true,
        );
      }
    };

    // Cancelling a reset and confirming one that changes no text must keep native history.
    assert.ok(template.endsWith("}"));
    await configuration.focus();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Backspace");
    assert.equal(await configuration.inputValue(), template.slice(0, -1));
    await resetTemplate("dismiss");
    assert.equal(await configuration.inputValue(), template.slice(0, -1));
    await configuration.press("ControlOrMeta+z");
    assert.equal(await configuration.inputValue(), template);
    await resetTemplate("accept");
    await configuration.press("ControlOrMeta+Shift+z");
    assert.equal(await configuration.inputValue(), template.slice(0, -1));

    // A reset that actually replaces the draft must discard the now-stale edit.
    await resetTemplate("accept");
    assert.equal(await configuration.inputValue(), template);
    await configuration.focus();
    await assertReplacedDraft(template);

    await page.keyboard.press("Control+End");
    await page.keyboard.press("Space");
    assert.equal(await configuration.inputValue(), template + " ");
    await page.keyboard.press("ControlOrMeta+z");
    assert.equal(await configuration.inputValue(), template);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    assert.equal(await configuration.inputValue(), template + " ");
    await page.keyboard.press("ControlOrMeta+z");
    assert.equal(await configuration.inputValue(), template);
    assert.deepEqual(nonAuthWriteRequests(requests), []);

    const record = (value: unknown): Record<string, unknown> => {
      assert.ok(value && typeof value === "object" && !Array.isArray(value));
      return Object.fromEntries(Object.entries(value));
    };
    const readValues = async () => record(JSON.parse(await configuration.inputValue()));
    const primary = (values: Record<string, unknown>) =>
      record(record(values.agents).defaults).model;
    const editAllow = async (allow: unknown, base?: string) => {
      const values = record(JSON.parse(base ?? (await configuration.inputValue())));
      values.plugins = { ...record(values.plugins ?? {}), allow };
      const raw = JSON.stringify(values, null, 2) + "\n";
      await openCreateTab(page, "configuration");
      await configuration.fill(raw);
      // The model controls the next step uses are on Basics.
      await openCreateTab(page, "basics");
      return raw;
    };
    const assertBlocked = async (raw: string) => {
      assert.equal(await configuration.inputValue(), raw, "the raw draft must remain exact");
      assert.equal(await configuration.getAttribute("aria-invalid"), "true");
      const feedback = await configuration.evaluate((node) => ({
        focused: node.ownerDocument.activeElement === node,
        messages: (node.getAttribute("aria-describedby") ?? "")
          .split(" ")
          .map((id) => node.ownerDocument.getElementById(id)?.textContent ?? ""),
      }));
      assert.equal(feedback.focused, true);
      assert.ok(
        feedback.messages.includes(
          "Set plugins.allow to an array of strings, or remove the field.",
        ),
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(nonAuthWriteRequests(requests), []);
      // The refusal selected the Configuration tab; the next step continues on Basics.
      await openCreateTab(page, "basics");
    };

    // With no primary in JSON, the list remains visible. Native change must be rolled back.
    for (const allow of ["codex", 7, null, ["keep-plugin", 7]]) {
      assert.equal(await choice.inputValue(), "");
      const raw = await editAllow(allow, template);
      await choice.selectOption("gpt-6-luna");
      await assertBlocked(raw);
      assert.equal(await choice.inputValue(), "");
      assert.equal(await manual.isVisible(), false);
    }
    await editAllow([], template);
    await choice.selectOption("gpt-6-luna");
    assert.equal(primary(await readValues()), "codex/gpt-6-luna");

    // A selected model must also roll back, then accept a genuine change after correction.
    const raw = await editAllow(7, template);
    await choice.selectOption("gpt-6-sol");
    await assertBlocked(raw);
    assert.equal(await choice.inputValue(), "gpt-6-luna");
    await editAllow([], template);
    await choice.selectOption("gpt-6-sol");
    assert.equal(await choice.inputValue(), "gpt-6-sol");
    assert.equal(primary(await readValues()), "codex/gpt-6-sol");

    // A blocked return to the list must keep the manual choice, including noncatalog IDs.
    for (const allow of ["codex", 7, null, ["keep-plugin", 7]]) {
      const raw = await editAllow(allow);
      assert.equal(await manual.inputValue(), "gpt-6-sol");
      await chooseList.click();
      await assertBlocked(raw);
      assert.equal(await manual.isVisible(), true);
      assert.equal(await manual.inputValue(), "gpt-6-sol");
      await manual.fill("custom-model-id");
      await manual.press("Tab");
      await assertBlocked(raw);
      assert.equal(await manual.inputValue(), "custom-model-id", "keep the manual draft for retry");
      await chooseList.click();
      await assertBlocked(raw);
      assert.equal(await manual.inputValue(), "custom-model-id");
      await editAllow(["keep-plugin"]);
      await chooseList.click();
      await choice.selectOption("gpt-6-sol");
      assert.deepEqual(record((await readValues()).plugins).allow, ["keep-plugin"]);
      assert.equal(await configuration.getAttribute("aria-invalid"), null);
    }

    // Valid authored lists, including absence and an empty list, survive model changes exactly.
    for (const allow of [undefined, [], ["keep-plugin", "codex"]]) {
      await editAllow(allow);
      await chooseList.click();
      await choice.selectOption("gpt-6-luna");
      const values = await readValues();
      assert.equal(primary(values), "codex/gpt-6-luna");
      assert.deepEqual(record(values.plugins).allow, allow);
      assert.equal(await configuration.getAttribute("aria-invalid"), null);
    }

    // Switching to Anthropic preserves this field and must not acquire Codex validation.
    await editAllow(7);
    const provider = page.getByLabel("Provider", { exact: true });
    const harness = page.getByLabel("Harness", { exact: true });
    const mode = page.getByLabel("Execution mode", { exact: true });
    const authMethod = page.getByLabel("Authentication method", { exact: true });
    await provider.selectOption("anthropic");
    assert.equal(await provider.inputValue(), "anthropic");
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await choice.isVisible(), true);
    assert.equal(await choice.inputValue(), "");
    assert.equal(record((await readValues()).plugins).allow, 7);
    assert.equal(await configuration.getAttribute("aria-invalid"), null);

    // Returning to Codex must preflight before changing the provider, catalog, or credentials.
    await choice.selectOption("claude-opus-5-5");
    assert.equal(primary(await readValues()), "anthropic/claude-opus-5-5");
    const anthropicDraft = await configuration.inputValue();
    const anthropicOptions = await optionValues(choice);
    const previousMode = await mode.inputValue();
    const previousAuth = await authMethod.inputValue();
    await provider.selectOption("openai");
    await assertBlocked(anthropicDraft);
    assert.equal(await provider.inputValue(), "anthropic");
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await mode.inputValue(), previousMode);
    assert.equal(await authMethod.inputValue(), previousAuth);
    assert.equal(await choice.inputValue(), "claude-opus-5-5");
    assert.deepEqual(await optionValues(choice), anthropicOptions);

    // Refresh rebuilds the form from its kept draft; rollback must use the restored provider.
    const originalProvider = await provider.elementHandle();
    assert.ok(originalProvider);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.waitForFunction((element) => !element.isConnected, originalProvider);
    await provider.waitFor({ state: "visible" });
    assert.equal(await configuration.inputValue(), anthropicDraft);
    assert.equal(await provider.inputValue(), "anthropic");
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await choice.inputValue(), "claude-opus-5-5");
    assert.deepEqual(await optionValues(choice), anthropicOptions);
    await provider.selectOption("openai");
    await assertBlocked(anthropicDraft);
    assert.equal(await provider.inputValue(), "anthropic");
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await mode.inputValue(), previousMode);
    assert.equal(await authMethod.inputValue(), previousAuth);
    assert.equal(await choice.inputValue(), "claude-opus-5-5");
    assert.deepEqual(await optionValues(choice), anthropicOptions);

    await editAllow([]);
    await provider.selectOption("openai");
    assert.equal(await provider.inputValue(), "openai");
    assert.equal(await harness.inputValue(), "codex");
    assert.equal(await choice.isVisible(), true);
    assert.equal(await choice.inputValue(), "");
    assert.equal(primary(await readValues()), undefined);
    assert.equal(await choice.locator('option[value="claude-opus-5-5"]').count(), 0);
    assert.equal(await choice.locator('option[value="gpt-6-sol"]').count(), 1);
    assert.equal(await configuration.getAttribute("aria-invalid"), null);
    await choice.selectOption("gpt-6-sol");
    assert.equal(primary(await readValues()), "codex/gpt-6-sol");

    // Authentication owns its picker even when the model reset refuses the malformed draft.
    const keySecret = page.getByLabel("API key Secret", { exact: true });
    const patSecret = page.getByLabel("Service account token Secret", { exact: true });
    const authDraft = await editAllow("codex");
    const authModel = await manual.inputValue();
    const authMode = await mode.inputValue();
    await authMethod.selectOption("codex_pat");
    await assertBlocked(authDraft);
    assert.equal(await authMethod.inputValue(), "codex_pat");
    assert.equal(await keySecret.isVisible(), false);
    assert.equal(await patSecret.isVisible(), true);
    assert.equal(await manual.inputValue(), authModel);
    assert.equal(await manual.isVisible(), true);
    assert.equal(await mode.inputValue(), authMode);
    await editAllow([]);
    await authMethod.selectOption("api_key");
    assert.equal(await keySecret.isVisible(), true);
    assert.equal(await patSecret.isVisible(), false);
    assert.equal(await choice.inputValue(), "");
    assert.equal(await configuration.getAttribute("aria-invalid"), null);
    await choice.selectOption("gpt-6-sol");
    assert.equal(primary(await readValues()), "codex/gpt-6-sol");

    // A refused Codex transition must leave the OpenClaw controls and policy together.
    await harness.selectOption("openclaw");
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(primary(await readValues()), "openai/gpt-6-sol");
    const harnessDraft = await editAllow("codex");
    const harnessModel = await manual.inputValue();
    const openClawMode = await mode.inputValue();
    const openClawAuth = await authMethod.inputValue();
    await harness.selectOption("codex");
    await assertBlocked(harnessDraft);
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await mode.inputValue(), openClawMode);
    assert.equal(await authMethod.inputValue(), openClawAuth);
    assert.equal(await manual.inputValue(), harnessModel);
    assert.equal(await manual.isVisible(), true);
    assert.equal(await keySecret.isVisible(), true);
    assert.equal(await patSecret.isVisible(), false);
    await editAllow([]);
    await harness.selectOption("codex");
    assert.equal(await harness.inputValue(), "codex");
    assert.equal(await mode.inputValue(), "dedicated");
    assert.equal(await authMethod.inputValue(), openClawAuth);
    assert.equal(await manual.inputValue(), harnessModel);
    assert.equal(primary(await readValues()), "codex/gpt-6-sol");
    assert.deepEqual(record((await readValues()).plugins).allow, []);
    assert.equal(await configuration.getAttribute("aria-invalid"), null);

    // Switching to Codex adds transport to an explicitly disabled native plugin.
    await harness.selectOption("openclaw");
    const native = { enabled: false };
    const openClaw = { ...(await readValues()), plugins: { entries: { codex: native } } };
    const nativeDraft = JSON.stringify(openClaw, null, 2);
    await openCreateTab(page, "configuration");
    await configuration.press("ControlOrMeta+a");
    await page.keyboard.insertText(nativeDraft);
    assert.equal(primary(await readValues()), "openai/gpt-6-sol");
    await openCreateTab(page, "basics");
    await harness.selectOption("codex");
    const projected = await readValues();
    assert.equal(primary(projected), "codex/gpt-6-sol");
    const projectedEntry = record(record(record(projected.plugins).entries).codex);
    assert.equal(projectedEntry.enabled, false);
    assert.ok(record(projectedEntry.config).appServer);

    // Return in one trusted edit so the input handler restores the native entry on that edit.
    const replacement = JSON.stringify({ ...openClaw, plugins: projected.plugins }, null, 2);
    await openCreateTab(page, "configuration");
    await configuration.press("ControlOrMeta+a");
    await page.keyboard.insertText(replacement);
    assert.equal(await harness.inputValue(), "openclaw");
    assert.equal(await configuration.inputValue(), nativeDraft);
    await assertReplacedDraft(nativeDraft);

    // Applying channel settings must keep the unrelated edit and retire its stale history.
    const edited = JSON.stringify({ ...openClaw, browser: { enabled: false } }, null, 2);
    await configuration.press("ControlOrMeta+a");
    await page.keyboard.insertText(edited);
    await page.keyboard.press("Tab");
    assert.equal(await configuration.inputValue(), edited);
    const configureSlack = page.getByRole("button", { name: "Configure Slack", exact: true });
    await openCreateTab(page, "channels");
    await waitForEnabled(configureSlack);
    await configureSlack.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: "Enable Slack", exact: true }).uncheck();
    await dialog.getByLabel("Direct-message policy", { exact: true }).selectOption("disabled");
    await dialog
      .getByRole("button", { name: "Apply channel settings", exact: true })
      .press("Space");
    await dialog.waitFor({ state: "hidden" });
    const applied = await configuration.inputValue();
    const values = record(JSON.parse(applied));
    const slack = record(record(values.channels).slack);
    assert.equal(slack.enabled, false);
    assert.equal(slack.dmPolicy, "disabled");
    assert.deepEqual(values.browser, { enabled: false });
    const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
    const status = page.getByRole("heading", { name: /Slack.*Disabled/ });
    const focused = (target: Locator) =>
      target.evaluate((node) => node.ownerDocument.activeElement === node);
    assert.equal(await focused(edit), true, "Apply returns focus to Edit Slack");
    const statusId = await status.getAttribute("id");
    assert.ok(
      statusId && (await edit.getAttribute("aria-describedby"))?.split(/\s+/).includes(statusId),
      "Edit Slack describes the updated channel status",
    );
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Space");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(edit), true, "Cancel returns focus to Edit Slack");
    await openCreateTab(page, "configuration");
    await configuration.focus();
    await assertReplacedDraft(applied);

    // In Embedded mode, Disable makes Edit unavailable. The updated status takes focus instead.
    await openCreateTab(page, "basics");
    await provider.selectOption("anthropic");
    assert.equal(await mode.inputValue(), "embedded");
    const embedded = await readValues();
    const channels = { ...record(embedded.channels), slack: { ...slack, enabled: true } };
    await openCreateTab(page, "configuration");
    await configuration.fill(JSON.stringify({ ...embedded, channels }, null, 2));
    await openCreateTab(page, "channels");
    await page.getByRole("button", { name: "Disable Slack", exact: true }).press("Space");
    assert.equal(await focused(status), true, "Disable focuses the updated Slack status");
    assert.equal(await edit.getAttribute("aria-disabled"), "true");
    assert.deepEqual(await readValues(), embedded);
    assert.deepEqual(errors, []);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });
}

test("Agent creation can return from manual model entry to the list and save the selected model", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Model selection round trip", { ready: true });
  const { page } = await newPage(t, fixture);
  // Save through the regular draft workflow; this case does not exercise provisioning.
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  const name = page.getByLabel("Agent name");
  await name.pressSequentially("Model selection round trip");
  const credential = page.getByLabel("API key Secret", { exact: true });
  const choice = page.getByLabel("Model", { exact: true });
  const model = page.getByLabel("Model ID", { exact: true });
  const configuration = page.getByLabel("Configuration JSON");

  await t.test(
    "Malformed selected-provider catalogs preserve the draft and recover through model choices",
    async () => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const requests = apiRequests(page, fixture.origin);
      await openAdvancedSettings(page);
      const record = (value: unknown): Record<string, unknown> => {
        assert.ok(isRecord(value));
        return value;
      };
      const readValues = async () => record(JSON.parse(await configuration.inputValue()));
      const primary = (values: Record<string, unknown>) =>
        record(record(values.agents).defaults).model;
      const chooseList = page.getByRole("button", {
        name: "Choose a model from the list",
        exact: true,
      });
      const original = await configuration.inputValue();
      const base = record(JSON.parse(original));
      const models = record(base.models ?? {});
      const providers = record(models.providers ?? {});
      const provider = record(providers.codex ?? {});
      const editCatalog = async (catalog: unknown, selected = false) => {
        const values = record(JSON.parse(original));
        const agents = record(values.agents ?? {});
        const defaults = record(agents.defaults ?? {});
        if (selected) {
          defaults.model = "codex/gpt-6-astra";
        } else {
          delete defaults.model;
        }
        values.agents = { ...agents, defaults };
        values.models = {
          ...models,
          providers: {
            ...providers,
            // An unrelated malformed list must not block a Codex selection.
            openai: { models: {} },
            codex: { ...provider, extra: { keep: true }, models: catalog },
          },
        };
        const raw = JSON.stringify(values, null, 2) + "\n";
        await openCreateTab(page, "configuration");
        await configuration.fill(raw);
        // The model controls the next step uses are on Basics.
        await openCreateTab(page, "basics");
        return raw;
      };
      const assertBlocked = async (raw: string) => {
        assert.equal(await configuration.inputValue(), raw);
        assert.equal(await configuration.getAttribute("aria-invalid"), "true");
        assert.equal(
          await configuration.evaluate((node) => node.ownerDocument.activeElement === node),
          true,
        );
        assert.equal(
          await page.locator("#configuration-json-error").textContent(),
          "Set models.providers.codex.models to an array of model objects with an id, or remove the field.",
        );
        assert.deepEqual(errors, []);
        assert.deepEqual(nonAuthWriteRequests(requests), []);
        // The refusal selected the Configuration tab; the next step continues on Basics.
        await openCreateTab(page, "basics");
      };

      // A native list change must roll back before it changes the hidden manual control.
      const raw = await editCatalog({});
      await choice.selectOption("gpt-6-sol");
      await assertBlocked(raw);
      assert.equal(await choice.inputValue(), "");
      assert.equal(await model.inputValue(), "");
      assert.equal(await choice.isVisible(), true);

      // JSON selection edits expose manual entry. Preserve the attempted ID for a retry.
      for (const catalog of [null, [null], [{ name: "missing id" }], [{ id: 7 }], {}]) {
        const invalid = await editCatalog(catalog, true);
        await model.fill("gpt-6-sol");
        await model.press("Tab");
        await assertBlocked(invalid);
        assert.equal(await model.inputValue(), "gpt-6-sol");
      }
      const invalid = await configuration.inputValue();
      await chooseList.click();
      await assertBlocked(invalid);
      assert.equal(await model.isVisible(), true);

      // Clearing a selection leaves the malformed catalog in place, so keep its warning.
      await model.fill("");
      await model.press("Tab");
      const cleared = await readValues();
      assert.equal(primary(cleared), undefined);
      assert.deepEqual(record(record(record(cleared.models).providers).codex).models, {});
      assert.equal(await configuration.getAttribute("aria-invalid"), "true");
      await openCreateTab(page, "configuration");
      assert.equal(await page.locator("#configuration-json-error").isVisible(), true);
      await openCreateTab(page, "basics");
      await model.fill("gpt-6-sol");
      await model.press("Tab");
      await assertBlocked(JSON.stringify(cleared, null, 2));

      // Provider replacement repairs the transport without an intervening raw JSON edit.
      const providerChoice = page.getByLabel("Provider", { exact: true });
      await providerChoice.selectOption("anthropic");
      assert.equal(await providerChoice.inputValue(), "anthropic");
      assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
      assert.equal(await choice.inputValue(), "");
      assert.ok((await optionValues(choice)).some(({ value }) => value === "claude-opus-5-5"));
      const replaced = await readValues();
      assert.deepEqual(record(replaced.models).providers, {});
      assert.equal(await configuration.getAttribute("aria-invalid"), null);
      await openCreateTab(page, "configuration");
      assert.equal(await page.locator("#configuration-json-error").isVisible(), false);
      assert.doesNotMatch(
        (await configuration.getAttribute("aria-describedby")) ?? "",
        /\bconfiguration-json-error\b/,
      );
      await openCreateTab(page, "basics");
      await choice.selectOption("claude-opus-5-5");
      const anthropic = await readValues();
      assert.equal(primary(anthropic), "anthropic/claude-opus-5-5");
      assert.deepEqual(record(record(record(anthropic.models).providers).anthropic).models, [
        { id: "claude-opus-5-5", name: "claude-opus-5-5" },
      ]);
      assert.deepEqual(errors, []);
      assert.deepEqual(nonAuthWriteRequests(requests), []);
      await providerChoice.selectOption("openai");

      // Correcting the list clears feedback and preserves extra catalog/provider fields.
      const retained = { id: "another-model", contextWindow: 8192, extra: { keep: true } };
      await editCatalog([{ id: "gpt-6-astra", cost: { input: 1 } }, retained], true);
      assert.equal(await configuration.getAttribute("aria-invalid"), null);
      await model.fill("  gpt-6-sol  ");
      await model.press("Tab");
      const corrected = await readValues();
      assert.equal(primary(corrected), "codex/gpt-6-sol");
      const correctedProviders = record(record(corrected.models).providers);
      const correctedProvider = record(correctedProviders.codex);
      assert.deepEqual(correctedProvider.extra, { keep: true });
      assert.deepEqual(correctedProviders.openai, { models: {} });
      assert.deepEqual(correctedProvider.models, [
        { id: "gpt-6-sol", name: "gpt-6-sol", cost: { input: 1 } },
        retained,
      ]);
      await openCreateTab(page, "configuration");
      assert.equal(await page.locator("#configuration-json-error").isVisible(), false);
      await openCreateTab(page, "basics");
      await chooseList.click();
      await choice.selectOption("gpt-6-luna");
      assert.equal(primary(await readValues()), "codex/gpt-6-luna");

      // Removing the field is also a supported correction; explicit null above is not.
      await editCatalog(undefined, true);
      await model.fill("gpt-6-sol");
      await model.press("Tab");
      const withoutCatalog = await readValues();
      assert.equal(primary(withoutCatalog), "codex/gpt-6-sol");
      assert.deepEqual(record(record(record(withoutCatalog.models).providers).codex).models, [
        { id: "gpt-6-sol", name: "gpt-6-sol" },
      ]);
      assert.equal(await configuration.getAttribute("aria-invalid"), null);
      assert.deepEqual(errors, []);
      assert.deepEqual(nonAuthWriteRequests(requests), []);

      // Return this shared browser to the original round-trip scenario.
      await openCreateTab(page, "configuration");
      await configuration.fill(original);
      await openCreateTab(page, "basics");
      if (await model.isVisible()) {
        await chooseList.click();
      }
    },
  );

  // JSON edits can change the provider; returning to the list must show its models.
  await choice.selectOption("gpt-6-astra");
  const values = JSON.parse(await configuration.inputValue());
  values.agents.defaults.model = "anthropic/custom-model-id";
  await openAdvancedSettings(page);
  await configuration.fill(JSON.stringify(values));
  await configuration.press("Tab");
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Choose a model from the list", exact: true }).click();
  assert.equal(
    (await optionValues(choice)).some(({ value }) => value === "claude-opus-5-5"),
    true,
  );
  assert.equal(
    (await optionValues(choice)).some(({ value }) => value === "gpt-6-astra"),
    false,
  );
  await choice.selectOption("claude-opus-5-5");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "anthropic/claude-opus-5-5",
  );
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  assert.equal(await choice.inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  const secret = await createModelCredentialSecret(page, "round-trip-model-key");
  assert.ok(secret, "Expected the created model credential Secret");
  await choice.selectOption("gpt-6-astra");
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  assert.equal(await choice.isVisible(), false);
  assert.equal(await model.evaluate((input) => input.ownerDocument.activeElement === input), true);
  assert.equal(await model.inputValue(), "gpt-6-astra");
  assert.equal(await model.evaluate((input: HTMLInputElement) => input.required), true);
  assert.equal(await choice.evaluate((input: HTMLSelectElement) => input.required), false);
  // A manual edit replaces the previous list selection in the same Configuration.
  await model.fill("gpt-6-sol");
  await model.press("Tab");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-6-sol",
  );
  await page.getByRole("button", { name: "Choose a model from the list", exact: true }).click();
  assert.equal(await choice.inputValue(), "gpt-6-sol");
  assert.equal(await model.isVisible(), false);
  assert.equal(await choice.isVisible(), true);
  assert.equal(await model.evaluate((input: HTMLInputElement) => input.required), false);
  assert.equal(await choice.evaluate((input: HTMLSelectElement) => input.required), true);
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-6-sol",
  );
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await model.fill("custom-model-id");
  await model.press("Tab");

  // Changing entry mode clears the custom model, but keeps the credential and other settings.
  await page.getByRole("button", { name: "Choose a model from the list", exact: true }).click();
  assert.equal(await model.isVisible(), false);
  assert.equal(await choice.isVisible(), true);
  assert.equal(await choice.evaluate((input) => input.ownerDocument.activeElement === input), true);
  assert.equal(await choice.inputValue(), "");
  assert.equal(
    await choice.evaluate((input: HTMLSelectElement) => input.validity.valueMissing),
    true,
  );
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  assert.equal(await credential.inputValue(), secretOptionLabel(secret));
  assert.equal(await name.inputValue(), "Model selection round trip");

  // Replace a typed, listed ID with another choice before saving.
  const enterManually = page.getByRole("button", { name: "Enter model ID manually", exact: true });
  const chooseFromList = page.getByRole("button", {
    name: "Choose a model from the list",
    exact: true,
  });
  await enterManually.click();
  await model.pressSequentially("gpt-5.6-luna");
  await model.press("Tab");
  await chooseFromList.click();
  assert.equal(await choice.inputValue(), "gpt-5.6-luna");
  await choice.selectOption("gpt-6.1-sol");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-6.1-sol",
  );

  // Repeated switches must still offer both modes without leaving a hidden required input.
  await enterManually.click();
  assert.equal(await model.inputValue(), "gpt-6.1-sol");
  // Check Undo separately. Redo can hide an unintended edit to the Agent name.
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await name.inputValue(), "Model selection round trip");
  assert.equal(await model.inputValue(), "gpt-6.1-sol");
  assert.equal(await model.evaluate((input) => input.ownerDocument.activeElement === input), true);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.press("Tab");
  assert.equal(await model.inputValue(), "gpt-6.1-sol");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-6.1-sol",
  );
  await chooseFromList.click();
  assert.equal(await choice.inputValue(), "gpt-6.1-sol");
  const agent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  assert.deepEqual(agent.harnessAuth, { method: "api_key", source: secret.ref });
  const savedConfiguration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(savedConfiguration.data.values.agents.defaults.model, "codex/gpt-6.1-sol");
});

test("Agent creation accepts a manual model outside the static list and saves through the real Agent API", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Manual model override", { ready: true });
  const presets = await fixture.request("GET", `/namespaces/${namespace.id}/presets`);
  const starter = (presets.data as PresetSummaryWire[]).find(
    (preset) => preset.name === "default-codex",
  );
  assert.ok(starter, "expected the default Codex Preset");
  const template = structuredClone(
    (await fixture.request("GET", `/namespaces/${namespace.id}/presets/${starter.id}`)).data
      .template,
  );
  template.configuration.values.browser = { enabled: false };
  assert.equal(
    (
      await fixture.request("PATCH", `/namespaces/${namespace.id}/presets/${starter.id}`, {
        body: { template },
      })
    ).status,
    200,
  );
  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  const name = page.getByLabel("Agent name");
  await name.pressSequentially("Manual model Agent");
  assert.equal(
    JSON.parse(await page.getByLabel("Configuration JSON").inputValue()).browser.enabled,
    false,
  );
  // Later Preset updates must not change the draft or the Configuration saved from it.
  template.configuration.values.browser.enabled = true;
  assert.equal(
    (
      await fixture.request("PATCH", `/namespaces/${namespace.id}/presets/${starter.id}`, {
        body: { template },
      })
    ).status,
    200,
  );
  // Replacing a typed model in the JSON editor must not leave Redo able to corrupt the draft.
  await page.getByRole("button", { name: "Enter model ID manually" }).click();
  const model = page.getByLabel("Model ID", { exact: true });
  await model.pressSequentially("gpt-5.6-luna");
  await model.press("Tab");

  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON");
  const original = await editor.inputValue();
  const replacement = original.replaceAll("gpt-5.6-luna", "gpt-6.1-sol");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(replacement);
  assert.equal(await model.inputValue(), "gpt-6.1-sol");

  // Walk back past the JSON edit, then forward again across both fields.
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await editor.inputValue(), original);
  assert.equal(await model.inputValue(), "gpt-5.6-luna");
  await openCreateTab(page, "basics");
  await model.click();
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await name.inputValue(), "Manual model Agent");
  assert.equal(await model.evaluate((input) => input.ownerDocument.activeElement === input), true);
  // The editor is on another tab, so its own Redo restores the replaced text.
  await openCreateTab(page, "configuration");
  await editor.press("ControlOrMeta+Shift+z");
  assert.equal(await editor.inputValue(), replacement);
  assert.equal(await model.inputValue(), "gpt-6.1-sol");
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Choose a model from the list", exact: true }).click();

  // Undo must not replay the earlier JSON edit over a later choice from the list.
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-astra");
  const fromList = await editor.inputValue();
  await openCreateTab(page, "configuration");
  await editor.press("ControlOrMeta+z");
  assert.equal(await editor.inputValue(), fromList);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  assert.equal(await editor.inputValue(), fromList);

  // Both editors have now been replaced. Returning to Model ID must not undo the name.
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await name.inputValue(), "Manual model Agent");
  assert.equal(await model.evaluate((input) => input.ownerDocument.activeElement === input), true);

  // A newer name edit still participates in the browser's ordinary history.
  await name.press("End");
  await name.pressSequentially(" II");
  await model.focus();
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await name.inputValue(), "Manual model Agent");
  assert.equal(await name.evaluate((input) => input.ownerDocument.activeElement === input), true);

  // Submit manual entry after a different list choice; only the manual model may be saved.
  const selectedSecret = await enterManualModel(
    page,
    "manual-model-key",
    "gpt-manual-account-model",
  );
  assert.ok(selectedSecret, "Expected the created model credential Secret");
  assert.deepEqual(
    secretPostRequests(requests, namespace.id).map((request) => request.body),
    [{ name: "Manual model Agent model credential", value: "manual-model-key" }],
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  const agent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  assert.deepEqual(agent.harnessAuth, { method: "api_key", source: selectedSecret.ref });
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  const configuration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(configuration.data.values.agents.defaults.model, "codex/gpt-manual-account-model");
  assert.equal(JSON.stringify(configuration.data).includes("manual-model-key"), false);
  assert.equal(configuration.data.values.browser.enabled, false);
  assert.equal(
    configuration.data.values.plugins.entries.codex.config.appServer.sandbox,
    "read-only",
  );
  assert.equal(
    configuration.data.values.plugins.entries.codex.config.appServer.approvalPolicy,
    "on-request",
  );
  // The chooser reads default-codex once, when the reader chooses it.
  assert.equal(
    pathRequests(requests, "GET", `/namespaces/${namespace.id}/presets/${starter.id}`).length,
    1,
  );
});

test("Agent creation recognizes its saved Configuration when JSON serializes negative zero as zero", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Configuration wire values", { ready: true });
  const root = `/namespaces/${namespace.id}`;
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Model temperature");
  await enterManualModel(page, "test-model-temperature-key", "gpt-4.1");
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON");
  const values = JSON.parse(await editor.inputValue());
  const model = values.agents.defaults.model;
  values.agents.defaults.models[model].params = { temperature: "zero" };
  // The input contains -0. The browser serializes that JSON number as 0 on the wire.
  await editor.fill(JSON.stringify(values).replace('"temperature":"zero"', '"temperature":-0'));
  const saved = page.waitForResponse(
    (response) =>
      response.url() === fixture.origin + root + "/configurations" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const response = await saved;
  assert.equal(response.status(), 201);
  const { data } = await response.json();
  assert.equal(data.values.agents.defaults.models[model].params.temperature, 0);
  const details = page.getByRole("combobox", {
    name: "Viewing version",
    exact: true,
  });
  await details.or(page.getByRole("alert").filter({ hasText: "Outcome unknown" })).waitFor();
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(
    agentPostRequests(requests, namespace.id).length,
    1,
    "the matching saved Configuration was recognized",
  );
  await details
    .getByRole("option", { name: "Draft · Editable Configuration", exact: true, selected: true })
    .waitFor({ state: "attached" });
});

test("Agent creation names the Configuration field that holds an inline model credential without showing it", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    filesystemConfiguration: true,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Create inline credential", { ready: true });
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Inline credential Agent");
  await enterManualModel(page, "inline-credential-model-key", "gpt-inline-credential");
  await openAdvancedSettings(page);
  // A pasted provider key is a value, not the Secret reference the field requires.
  const sentinel = `synthetic-inline-key-${randomUUID()}`;
  const configuration = page.getByLabel("Configuration JSON");
  const edited = JSON.parse(await configuration.inputValue());
  edited.models = {
    ...edited.models,
    providers: { ...edited.models?.providers, openai: { apiKey: sentinel } },
  };
  await configuration.fill(JSON.stringify(edited, null, 2));
  // The preflight checks the selected model credential Secret against the Configuration as Agent
  // save would (finding 2391), so it refuses the inline key before the Configuration is saved.
  const rejected = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/validate` &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await rejected).status(), 400);
  const feedback = page.getByRole("alert").filter({
    hasText:
      "Configuration field /models/providers/openai/apiKey holds a credential value inline, where a reference is required. Store the key as a Secret and select it as the Agent's model credential instead.",
  });
  await feedback.waitFor();
  // Only the editor holds the key; the explanation never repeats it.
  const explanation = await feedback.textContent();
  assert.ok(explanation, "expected the explanation of the credential field");
  assert.equal(explanation.includes(sentinel), false);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  await waitForEnabled(configuration);
});

test("Agent creation reports unavailable Secret storage before creating Configuration or Agent", async (t) => {
  const fixture = await createConsoleAppFixture(t, { secretDriver: null });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Missing Secret storage", { ready: true });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Unavailable Agent");
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  const failed = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/secrets` &&
      response.request().method() === "POST",
  );
  await openCreateSecretDialog(page, "API key Secret");
  const dialog = page.getByRole("dialog", { name: "Create model credential Secret" });
  await dialog.getByLabel("Value", { exact: true }).fill("unused-no-driver-key");
  await dialog.getByRole("button", { name: "Create Secret", exact: true }).click();
  assert.equal((await failed).status(), 503);
  await dialog
    .getByRole("alert")
    .filter({ hasText: /outcome could not be confirmed/i })
    .waitFor();
  assert.equal(await dialog.isVisible(), true);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
});

test("Agent creation shows the API's duplicate-name conflict, a not-ready Namespace, generic text for other conflicts, and keeps the form usable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Duplicate Agent name", { ready: true });
  await fixture.createAgent(namespace.id, "Taken Agent");
  const { page } = await newPage(t, fixture);
  // The regular create path, which skips the provisioning job.
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill("Taken Agent");
  await enterManualModel(page, "duplicate-name-model-key", "gpt-duplicate-name");
  const agentsUrl = `${fixture.origin}/namespaces/${namespace.id}/agents`;
  const agentPost = (response: Response) =>
    response.url() === agentsUrl && response.request().method() === "POST";

  // The preflight refuses a name another Agent has with create's 409, before the form saves a
  // Configuration it could no longer change, and marks the name field (finding 2420).
  const preflight = page.waitForResponse(
    (response) =>
      response.url() === `${agentsUrl}/validate` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await preflight).status(), 409);
  await page.getByRole("alert").filter({ hasText: AGENT_NAME_CONFLICT }).waitFor();
  await assertAgentNameTaken(page);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  // Another name clears the mark; the conflicts below come after the Configuration is saved.
  await page.getByLabel("Agent name").fill("Racing Agent");
  assert.equal(await page.getByLabel("Agent name").getAttribute("aria-invalid"), null);
  // Only the taken-name sentence marks the field: the preflight's other 409s do not.
  await page.route(
    `${agentsUrl}/validate`,
    (route) =>
      route.fulfill(
        apiErrorResponse(409, "RESOURCE_CONFLICT", "The Namespace does not accept new Agents.", {
          requestId: "req_00000000-0000-4000-8000-000000000408",
        }),
      ),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "req_00000000-0000-4000-8000-000000000408" })
    .waitFor();
  assert.equal(await page.getByText(AGENT_NAME_CONFLICT).count(), 0);
  assert.equal(await page.getByLabel("Agent name").getAttribute("aria-invalid"), null);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();

  // Any other conflict keeps the generic text: plain conflicts reach the client as "The
  // requested platform resource already exists.", which would mislead on this form.
  const otherConflict = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "RESOURCE_CONFLICT",
          message: RESOURCE_CONFLICT,
        },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
      }),
    });
  };
  await page.route(agentsUrl, otherConflict);
  const conflicted = page.waitForResponse(agentPost);
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await conflicted).status(), 409);
  await page
    .getByRole("alert")
    .filter({
      hasText:
        "Agent creation conflicts with the saved state. Check the Agent name and selections, then try again. Request ID: req_00000000-0000-4000-8000-000000000409",
    })
    .waitFor();
  assert.equal(await page.getByText(RESOURCE_CONFLICT).count(), 0);
  assert.equal(await page.getByLabel("Agent name").getAttribute("aria-invalid"), null);
  await page.unroute(agentsUrl, otherConflict);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();

  // A typed conflict, here the Compute Driver refusing a gateway setting the saved
  // Configuration holds (ComputeGatewaySettingError), names its cause (finding 2538).
  const gatewayRefusal =
    "Configuration setting gateway.tls.enabled must be omitted or false: Compute uses the native HTTP listener for readiness and private traffic.";
  const typedConflict = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RESOURCE_CONFLICT", message: gatewayRefusal },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000411" },
      }),
    });
  };
  await page.route(agentsUrl, typedConflict);
  const typed = page.waitForResponse(agentPost);
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await typed).status(), 409);
  await page
    .getByRole("alert")
    .filter({
      hasText: `${gatewayRefusal} Check the Agent name and selections, then try again. Request ID: req_00000000-0000-4000-8000-000000000411`,
    })
    .waitFor();
  await page.unroute(agentsUrl, typedConflict);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();

  // A Namespace that is still provisioning is named as the cause, not a saved-state conflict.
  const notReady = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "NAMESPACE_NOT_READY", message: NAMESPACE_NOT_READY },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000410" },
      }),
    });
  };
  await page.route(agentsUrl, notReady);
  const refused = page.waitForResponse(agentPost);
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await refused).status(), 409);
  await page
    .getByRole("alert")
    .filter({
      hasText: `${CONSOLE_NAMESPACE_NOT_READY} Request ID: req_00000000-0000-4000-8000-000000000410`,
    })
    .waitFor();
  assert.equal(await page.getByText(/conflicts with the saved state/).count(), 0);
  await page.unroute(agentsUrl, notReady);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();

  // Another create takes the name after the preflight: the API's own 409 names it too.
  await raceAgentName(page, fixture, namespace.id, "Racing Agent");
  const rejected = page.waitForResponse(agentPost);
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await rejected).status(), 409);
  const feedback = page.getByRole("alert").filter({ hasText: AGENT_NAME_CONFLICT });
  await feedback.waitFor();
  const feedbackText = (await feedback.textContent()) ?? "";
  assert.ok(feedbackText.startsWith(AGENT_NAME_CONFLICT), feedbackText);
  assert.match(feedbackText.slice(AGENT_NAME_CONFLICT.length), /^( Request ID: req_[0-9a-f-]+)?$/);
  const name = page.getByLabel("Agent name");
  const create = page.getByRole("button", { name: "Create Agent" });
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  await waitForEnabled(name);
  await waitForEnabled(create);
  await assertAgentNameTaken(page);

  // A new name saves through the same Configuration.
  await name.fill("Free Agent");
  const saved = page.waitForResponse(agentPost);
  await create.click();
  const response = await saved;
  assert.equal(response.status(), 201);
  const agent: AgentWire = (await response.json()).data;
  assert.equal(agent.name, "Free Agent");
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
});

test("Agent creation reuses its saved Secret and Configuration after an Agent creation conflict", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Partial save retry", { ready: true });
  const values = nativeValues("partial-save", { harnessId: "codex", providerModel: "gpt-5.1" });
  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  requests.length = 0;
  await page.getByLabel("Agent name").fill("Retry Agent");
  const selectedSecret = await createModelCredentialSecret(page, "retry-model-api-key");
  assert.ok(selectedSecret, "Expected the created model credential Secret");
  assert.equal(
    await page.getByLabel("API key Secret", { exact: true }).inputValue(),
    secretOptionLabel(selectedSecret),
  );
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-5.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  assert.deepEqual(pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`), []);
  await openCreateTab(page, "workspace");
  await page.getByLabel("SOUL.md", { exact: true }).fill("# Keep this draft\n");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));

  const configurationResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
      response.request().method() === "POST",
  );
  const deniedAgentResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents` &&
      response.request().method() === "POST",
  );
  // Another create takes the name after the preflight, so the Secret and Configuration are saved
  // before the API refuses the Agent.
  await raceAgentName(page, fixture, namespace.id, "Retry Agent");
  await page.getByRole("button", { name: "Create Agent" }).click();
  const savedConfiguration = await (await configurationResponse).json();
  assert.equal((await deniedAgentResponse).status(), 409);
  await page
    .getByText(`Configuration saved: ${savedConfiguration.data.id}.`, { exact: false })
    .waitFor();
  await page.getByText(AGENT_NAME_CONFLICT).waitFor();
  assert.equal(
    await page
      .getByRole("heading", {
        name: "Recover from a rejected Agent save",
        includeHidden: true,
      })
      .isVisible(),
    false,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Reload repository choices", includeHidden: true })
      .isVisible(),
    false,
  );
  await openCreateTab(page, "configuration");
  assert.equal(await page.getByLabel("Configuration JSON").isDisabled(), true);
  assert.equal(
    await page.getByLabel("API key Secret", { exact: true }).inputValue(),
    secretOptionLabel(selectedSecret),
  );
  await openCreateTab(page, "basics");
  assert.equal(await page.getByLabel("API key Secret", { exact: true }).isDisabled(), true);
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Harness", { exact: true }).isDisabled(), true);
  assert.equal(await page.getByLabel("Authentication method", { exact: true }).isDisabled(), true);
  await openCreateTab(page, "configuration");
  assert.equal(await page.getByRole("button", { name: "Reset template" }).isDisabled(), true);
  assert.deepEqual(
    configurationPostRequests(requests, namespace.id).map((request) => request.body),
    [{ kind: "agent", values }],
  );
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);

  assert.equal(
    await page.getByLabel("SOUL.md", { exact: true }).inputValue(),
    "# Keep this draft\n",
  );
  await openCreateTab(page, "workspace");
  assert.equal(await page.getByLabel("SOUL.md", { exact: true }).isEnabled(), true);
  await openCreateTab(page, "workspace");
  await page.getByLabel("SOUL.md", { exact: true }).fill("# Corrected draft\n");
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("Retry Agent Corrected");
  const retryResponse = await submitCreateAgent(page, fixture, namespace.id);
  const retried = await retryResponse.json();
  assert.equal(retried.data.name, "Retry Agent Corrected");
  assert.equal(retried.data.harnessAuth.method, "api_key");
  assert.equal(retried.data.configurationId, savedConfiguration.data.id);
  assert.equal(retried.data.activeRevisionId, undefined);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.deepEqual(
    secretPostRequests(requests, namespace.id).map(({ body }) => body),
    [{ name: "Retry Agent model credential", value: "retry-model-api-key" }],
  );
  const attempts = agentPostRequests(requests, namespace.id).map(
    ({ body }) => body as CreateAgentBody,
  );
  assert.equal(attempts.length, 2);
  const [first, corrected] = attempts;
  assert.ok(first && corrected, "expected both Agent submissions");
  assert.deepEqual(first.harnessAuth, {
    method: "api_key",
    source: selectedSecret.ref,
  });
  assert.deepEqual(corrected.harnessAuth, {
    method: "api_key",
    source: selectedSecret.ref,
  });
  assert.deepEqual(retried.data.harnessAuth, { method: "api_key", source: selectedSecret.ref });
  assert.equal(first.initialWorkspaceFiles?.["SOUL.md"], "# Keep this draft\n");
  assert.equal(corrected.initialWorkspaceFiles?.["SOUL.md"], "# Corrected draft\n");
  for (const body of attempts) {
    assert.equal(body.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
  }
});

test("Agent creation retries a denied credential grant without duplicating its saved resources", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  const installation = await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Credential grant retry", { ready: true });
  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  // Native IAM denies the administrator's grant authority after the session found it allowed. A
  // session that already knows it is refused sends no grant at all (finding 2109).
  const deniedGrant = restrict(fixture.policy, "administer", "installation", {
    resourceId: installation.id,
  });
  await page.getByLabel("Agent name").fill("Grant retry Agent");
  await enterManualModel(page, "grant-retry-key", "gpt-4.1");
  const agent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  await page
    .getByRole("alert")
    .filter({ hasText: /Agent was created, but credential access is not confirmed/ })
    .waitFor();
  assert.match(
    (await page.getByRole("link", { name: "Open saved Agent" }).getAttribute("href")) ?? "",
    new RegExp(agent.id),
  );
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  const bindingPath = `/namespaces/${namespace.id}/iam/access-bindings`;
  assert.equal(pathRequests(requests, "POST", bindingPath).length, 0);
  liftRestriction(fixture.policy, deniedGrant);

  // The binding is really committed; only its response is lost before the browser sees it.
  await page.route(`**${bindingPath}`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "Retry credential access" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /credential access is not confirmed.*interrupted/ })
    .waitFor();
  await page.unroute(`**${bindingPath}`);
  await page.getByRole("button", { name: "Retry credential access" }).click();
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  const bindings = await fixture.request("GET", bindingPath);
  assert.equal(bindings.status, 200);
  const grants: IAMAccessBindingWire[] = bindings.data;
  assert.equal(grants.length, 1);
  const [grant] = grants;
  assert.ok(grant && "resourceId" in grant, "expected a resource-specific credential grant");
  assert.equal(grant.subjectId, agent.servicePrincipalId);
  assert.ok(agent.harnessAuth && "source" in agent.harnessAuth);
  assert.equal(grant.resourceId, agent.harnessAuth.source.id);
  assert.equal(pathRequests(requests, "POST", bindingPath).length, 1);
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/iam/roles`).length, 1);
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 1);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
});

for (const swapped of ["Agent", "service principal"]) {
  test(`Agent creation does not grant a model Secret to a different ${swapped} in the response`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Agent response identity", { ready: true });
    const other = await fixture.createAgent(namespace.id, "Another Agent", nativeValues("other"));
    const agents = `/namespaces/${namespace.id}/agents`;
    const bindings = `/namespaces/${namespace.id}/iam/access-bindings`;
    const { page } = await newPage(t, fixture);
    await routeInstallationWithoutProvisioning(page, fixture);
    const requests = apiRequests(page, fixture.origin);
    let created: AgentWire | undefined;
    await page.route(`**${agents}`, async (route) => {
      if (route.request().method() !== "POST") {
        return route.continue();
      }
      // Commit the requested Agent. Substitute a different real Agent, or only its service principal.
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      const { data, meta } = await response.json();
      assert.equal(data.name, "New Agent");
      assert.notEqual(data.configurationId, other.configurationId);
      assert.notEqual(data.servicePrincipalId, other.servicePrincipalId);
      created = data as AgentWire;
      const swappedData =
        swapped === "Agent" ? other : { ...data, servicePrincipalId: other.servicePrincipalId };
      await route.fulfill({ status: 201, json: { data: swappedData, meta } });
    });
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    await page.getByLabel("Agent name").fill("New Agent");
    const secret = await enterManualModel(page, "test-create-response-key");
    assert.ok(secret, "Expected the created model credential Secret");
    await page.getByRole("button", { name: "Create Agent" }).click();
    const warning = page.getByRole("alert").filter({
      hasText: swapped === "Agent" ? "Outcome unknown" : "service principal could not be confirmed",
    });
    // If creation incorrectly continues to Agent details, inspect the actual grant before failing.
    await warning
      .or(page.getByRole("combobox", { name: "Viewing version", exact: true }))
      .waitFor();
    const saved = await fixture.request("GET", bindings);
    assert.equal(saved.status, 200);
    const grants: IAMAccessBindingWire[] = saved.data;
    assert.equal(
      grants.some(
        (binding) =>
          binding.subjectId === other.servicePrincipalId &&
          "resourceId" in binding &&
          binding.resourceId === secret.id,
      ),
      false,
      "the unrelated Agent must not get access to this model Secret",
    );
    assert.equal(pathRequests(requests, "POST", bindings).length, 0);
    assert.equal(agentPostRequests(requests, namespace.id).length, 1);
    await warning.waitFor();
    if (swapped === "Agent") {
      assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
      return;
    }

    assert.ok(created);
    const agent = created;
    const path = `${agents}/${agent.id}`;
    assert.equal(pathRequests(requests, "GET", path).length, 1);
    const reread = page.waitForResponse((response) => response.url() === fixture.origin + path);
    await page.getByRole("button", { name: "Retry credential access" }).click();
    assert.equal((await reread).status(), 200);
    await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
    const recovered: IAMAccessBindingWire[] = await fixture.addedAccessBindings(namespace.id);
    assert.deepEqual(
      recovered.map((binding) => [
        binding.subjectId,
        "resourceId" in binding && binding.resourceId,
      ]),
      [[agent.servicePrincipalId, secret.id]],
      "the explicit retry grants only the saved Agent access to the selected Secret",
    );
    assert.equal(agentPostRequests(requests, namespace.id).length, 1);
    assert.equal(pathRequests(requests, "POST", bindings).length, 1);
  });
}

for (const collection of ["secrets", "configurations", "agents"]) {
  test(`Agent creation blocks duplicate writes after losing the committed ${collection} response`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace(`Uncertain ${collection}`, { ready: true });
    const { page } = await newPage(t, fixture);
    // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
    await routeInstallationWithoutProvisioning(page, fixture);
    const requests = apiRequests(page, fixture.origin);
    const path = `/namespaces/${namespace.id}/${collection}`;
    let committed: { id: string } | undefined;
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      committed = (await response.json()).data;
      await route.abort("failed");
    });
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    await page.getByLabel("Agent name").fill(`Uncertain ${collection} Agent`);
    if (collection === "secrets") {
      await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
      await openCreateSecretDialog(page, "API key Secret");
      const dialog = page.getByRole("dialog", { name: "Create model credential Secret" });
      await dialog.getByLabel("Value", { exact: true }).fill("uncertain-artifact-key");
      await dialog.getByRole("button", { name: "Create Secret", exact: true }).click();
      await dialog
        .getByRole("alert")
        .filter({ hasText: /outcome could not be confirmed/i })
        .waitFor();
      assert.ok(committed?.id);
      assert.equal((await fixture.request("GET", `${path}/${committed.id}`)).status, 200);
      assert.equal(pathRequests(requests, "POST", path).length, 1);
      assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
      assert.equal(agentPostRequests(requests, namespace.id).length, 0);
      return;
    }
    const selectedSecret = await enterManualModel(page, "uncertain-artifact-key", "gpt-4.1");
    assert.equal(
      await page.getByLabel("API key Secret", { exact: true }).inputValue(),
      secretOptionLabel(selectedSecret),
    );
    await page.getByRole("button", { name: "Create Agent" }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: /Outcome unknown/ })
      .waitFor();
    assert.ok(committed?.id);
    assert.equal((await fixture.request("GET", `${path}/${committed.id}`)).status, 200);
    assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Start over" }).isDisabled(), true);
    // Even programmatic form resubmission must respect the unknown-commit boundary.
    await page
      .locator("#create-agent-form")
      .evaluate((form: HTMLFormElement) => form.requestSubmit());
    assert.equal(pathRequests(requests, "POST", path).length, 1);
    const sequence = ["secrets", "configurations", "agents"];
    for (const later of sequence.slice(sequence.indexOf(collection) + 1)) {
      assert.equal(
        pathRequests(requests, "POST", `/namespaces/${namespace.id}/${later}`).length,
        0,
      );
    }
  });
}

// The Agents list painted "Reading deployment…" in each row, then each failed row's 5-7 line
// error landed: the row grew from 93 to 208 px and the table re-flowed its columns, CLS
// 0.040-0.074 on every load (finding 1488). A settled cell is the outcome link and one note
// line, which fit the two lines the Agent cell gives the row: the error is on one line (its full
// text in the title and on the Agent page), and the columns keep their widths.
test("the Agents list does not move when failed deployments land", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Steady Agents list", { ready: true });
  const agents = [
    ["Alpha failed", "RUNTIME_MODEL_PROBE_FAILED", 500],
    ["Beta completed", null, 650],
    ["Gamma failed", "RUNTIME_AUTHENTICATION_FAILED", 800],
    ["Delta completed", null, 950],
    ["Epsilon failed", "CONVERGENCE_DEADLINE_EXCEEDED", 1100],
    ["Zeta completed", null, 1250],
  ] as const;
  const records = [];
  for (const [name, code, delay] of agents) {
    const agent = await fixture.createAgent(namespace.id, name, nativeValues(name));
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const error = code ? persistedDeploymentError(code) : null;
    records.push({
      name,
      error,
      delay,
      agentId: agent.id,
      revisionId: revision.id,
      url: `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`,
    });
  }
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const { page } = await newPage(t, fixture, { context: { viewport } });
    // Each record settles on its own, as on a live cluster.
    for (const record of records) {
      await page.route(record.url, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, record.delay));
        await route
          .fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              data: {
                deploymentId: record.revisionId,
                namespaceId: namespace.id,
                agentId: record.agentId,
                status: record.error ? "failed" : "succeeded",
                error: record.error,
                warnings: [],
                progress: null,
              },
              meta: { requestId: "req_test_steady_agents_list" },
            }),
          })
          .catch(() => {});
      });
    }
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByRole("link", { name: "Zeta completed" }).waitFor();
    await page.addInitScript(recordLayoutShifts);
    // A full load, so no recent input excuses a shift.
    await page.reload();
    for (const { name, error } of records) {
      const row = page.getByRole("row").filter({ hasText: name });
      await row
        .getByRole("link", { name: error ? "v1 · Failed" : "v1 · Completed", exact: true })
        .waitFor();
    }
    await page.evaluate(() => globalThis.document.fonts.ready);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const { shift, shifts } = await takeLayoutShifts(page);
    t.diagnostic(`${viewport.width}x${viewport.height} shift ${shift}: ${JSON.stringify(shifts)}`);
    assert.ok(shift < 0.01, `${viewport.width}x${viewport.height} shift ${shift}`);
    // The whole error stays readable in the row.
    for (const { name, error } of records) {
      if (!error) {
        continue;
      }
      const note = page
        .getByRole("row")
        .filter({ hasText: name })
        .getByText(error.message, { exact: true });
      assert.equal(await note.getAttribute("title"), error.message);
    }
  }
});

async function preparePasswordPresetRecovery(t: TestContext, name: string) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace(name, { ready: true });
  const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: await shippedPreset("standard-codex"),
  });
  assert.equal(preset.status, 201, JSON.stringify(preset.body));
  const { page } = await newPage(t, fixture);
  await routeDedicatedProvisioning(page, fixture, namespace);
  const requests = apiRequests(page, fixture.origin);
  const namespacePath = `/namespaces/${namespace.id}`;
  const secrets = namespacePath + "/secrets";
  const provision = namespacePath + "/agents/provision";
  const post = (path: string) =>
    page.waitForResponse(
      (r) => r.url() === fixture.origin + path && r.request().method() === "POST",
    );
  const submit = (status: number) =>
    submitCreateAgent(page, fixture, namespace.id, { path: "agents/provision", status });
  const failed = page.getByText(
    `${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`,
  );
  const openPreset = async () => {
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByRole("heading", { name: "Create Agent" }).waitFor();
    await page.getByLabel("Preset template").selectOption(preset.data.id);
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Model", { exact: true }).fill("gpt-5.1");
    await page.getByLabel("Model Secret", { exact: true }).fill("sk-deleted-saved-secret");
    await page.getByRole("button", { name: "Use Preset" }).click();
  };
  const readSavedSecret = async (responsePromise: Promise<Response>) => {
    const response = await responsePromise;
    assert.equal(response.status(), 201);
    const saved: unknown = await response.json();
    assert.ok(Check(SecretResponse, saved));
    return saved.data;
  };
  const retryDeletedSecret = async (id: string, jobUrl: string) => {
    // The Secret lifecycle uses the fixture controller. The simulated durable job returns its
    // named retry refusal only after the Secret has actually gone.
    const secretPath = `${secrets}/${id}`;
    assert.equal((await fixture.request("DELETE", secretPath)).status, 204);
    assert.equal((await fixture.request("GET", secretPath)).status, 404);
    const retryPath = jobUrl + "/retry";
    const refusal = `Secret ${id}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`;
    await page.route(fixture.origin + retryPath, (route) =>
      route.fulfill(apiErrorResponse(409, "RESOURCE_CONFLICT", refusal)),
    );
    const refused = post(retryPath);
    const retry = page.getByRole("button", { name: "Retry provisioning request" });
    await retry.click();
    assert.equal((await refused).status(), 409);
    await page
      .getByRole("alert")
      .filter({ hasText: `${refusal} Replace the deleted resource, then select Create Agent` })
      .waitFor();
    assert.equal(await retry.isVisible(), false);
    return retryPath;
  };
  return {
    fixture,
    namespace,
    page,
    requests,
    secrets,
    provision,
    post,
    submit,
    failed,
    openPreset,
    readSavedSecret,
    retryDeletedSecret,
  };
}

// An open password-Preset form recovers by typing and registering a replacement key.
test("Dedicated Agent creation clears a deleted saved Secret for a fresh request", async (t) => {
  const {
    fixture,
    namespace,
    page,
    requests,
    secrets,
    provision,
    post,
    submit,
    failed,
    openPreset,
    readSavedSecret,
    retryDeletedSecret,
  } = await preparePasswordPresetRecovery(t, "Open password recovery");

  const firstJob = provisioningJob(namespace.id, "work_open_original");
  await routeProvisioningJob(page, fixture, firstJob, [firstJob.failed({ phase: "admitted" })]);
  await openPreset();
  const password = page.getByLabel("API key", { exact: true });
  const firstSecret = post(secrets);
  const admitted = await submit(202);
  const original = await readSavedSecret(firstSecret);
  const originalPlan: ProvisionAgentBody = admitted.request().postDataJSON();
  assert.deepEqual(originalPlan.harnessAuth, { method: "api_key", source: original.ref });
  await failed.waitFor();
  assert.equal(await password.isDisabled(), true);

  const retryPath = await retryDeletedSecret(original.id, firstJob.url);
  await waitForEnabled(password);
  const agentName = page.getByLabel("Agent name", { exact: true });
  await agentName.fill("Open password recovery replacement");
  await password.fill("synthetic-replacement-key");
  const nextJob = provisioningJob(namespace.id, "work_open_replacement");
  await routeProvisioningJob(page, fixture, nextJob, [nextJob.failed({ phase: "admitted" })]);
  const nextSecret = post(secrets);
  const readmitted = await submit(202);
  const replacement = await readSavedSecret(nextSecret);
  const replacementPlan: ProvisionAgentBody = readmitted.request().postDataJSON();
  assert.notEqual(replacement.id, original.id);
  assert.notEqual(replacementPlan.requestId, originalPlan.requestId);
  assert.deepEqual(replacementPlan, {
    ...originalPlan,
    name: "Open password recovery replacement",
    requestId: replacementPlan.requestId,
    harnessAuth: { method: "api_key", source: replacement.ref },
  });
  await failed.waitFor();
  assert.equal(pathRequests(requests, "POST", retryPath).length, 1);
  assert.equal(pathRequests(requests, "POST", secrets).length, 2);
  assert.equal(pathRequests(requests, "POST", provision).length, 2);
});

// A restored password Preset uses its saved Secret as the selected credential. If Retry
// confirms that Secret was deleted, Create must require a replacement before sending a new plan.
test("Dedicated Agent creation clears a deleted saved Secret after Refresh", async (t) => {
  const {
    fixture,
    namespace,
    page,
    requests,
    secrets,
    provision,
    post,
    submit,
    failed,
    openPreset,
    readSavedSecret,
    retryDeletedSecret,
  } = await preparePasswordPresetRecovery(t, "Deleted saved Secret Agent");
  const nextSecret = await fixture.createSecret(
    namespace.id,
    "Replacement model key",
    "synthetic-replacement-key",
  );
  const job = provisioningJob(namespace.id, "work_1");
  await routeProvisioningJob(page, fixture, job, [job.failed({ phase: "admitted" })]);
  // A save-time name conflict definitively refuses the first admission after the form saves
  // the password as a real Secret. This allows the Console to keep and restore the draft.
  await page.route(
    fixture.origin + provision,
    (route) => route.fulfill(apiErrorResponse(409, "RESOURCE_CONFLICT", AGENT_NAME_CONFLICT)),
    { times: 1 },
  );
  await openPreset();
  const password = page.getByLabel("API key", { exact: true });
  const oldInput = await password.elementHandle();
  assert.ok(oldInput);
  const secretCreated = post(secrets);
  await submit(409);
  const saved = await readSavedSecret(secretCreated);
  const savedStatus = page.getByRole("status").filter({ hasText: `Secret saved: ${saved.id}.` });
  await page.getByRole("alert").filter({ hasText: AGENT_NAME_CONFLICT }).waitFor();
  await savedStatus.waitFor();
  assert.equal(await password.isDisabled(), true);

  // Toolbar Refresh restores the saved Secret into the picker without retaining the password.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction((input) => !input.isConnected, oldInput);
  const picker = page.getByLabel("API key Secret", { exact: true });
  await picker.waitFor();
  assert.equal(await picker.isDisabled(), true);
  const agentName = page.getByLabel("Agent name", { exact: true });
  await waitForEnabled(agentName);
  await agentName.fill("Deleted saved Secret Agent 2");
  const admitted = await submit(202);
  const original: ProvisionAgentBody = admitted.request().postDataJSON();
  assert.deepEqual(original.harnessAuth, { method: "api_key", source: saved.ref });
  await failed.waitFor();

  const retryPath = await retryDeletedSecret(saved.id, job.url);
  await waitForEnabled(picker);
  const staleStatusCount = await savedStatus.count();

  // Observe either the required-field error or an unexpected provisioning POST so the
  // regression has a concrete result on the old form without relying on a no-request timeout.
  const unchangedCreate = Promise.race([
    page
      .getByText("API key Secret is required.", { exact: true })
      .waitFor()
      .then(() => "required"),
    post(provision).then(() => "provision POST"),
  ]);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.deepEqual(
    {
      staleStatusCount,
      result: await unchangedCreate,
      provisionPosts: pathRequests(requests, "POST", provision).length,
    },
    { staleStatusCount: 0, result: "required", provisionPosts: 2 },
    "A deleted Secret must disappear from saved status and Create must require a replacement",
  );

  await selectSecret(page, "API key Secret", nextSecret);
  const nextJob = provisioningJob(namespace.id, "work_2");
  await routeProvisioningJob(page, fixture, nextJob, [nextJob.failed({ phase: "admitted" })]);
  const readmitted = await submit(202);
  const replacement: ProvisionAgentBody = readmitted.request().postDataJSON();
  assert.notEqual(replacement.requestId, original.requestId);
  assert.deepEqual(replacement, {
    ...original,
    requestId: replacement.requestId,
    harnessAuth: { method: "api_key", source: nextSecret.ref },
  });
  await failed.waitFor();
  assert.equal(pathRequests(requests, "POST", retryPath).length, 1);
  assert.equal(pathRequests(requests, "POST", provision).length, 3);
  assert.equal(pathRequests(requests, "POST", secrets).length, 1);
});

test("Dedicated Agent creation registers a replacement for a deleted Credential Source", async (t) => {
  let now = Date.now();
  const registrations: string[] = [];
  const unused = async () => assert.fail("Unexpected Gateway operation before deployment");
  const gateway: CredentialGatewayDriver = {
    id: "model-source-gateway",
    implementation: "test-model-source",
    capability: "credential_gateway",
    validateSourceConfig() {},
    async listSourceTypes() {
      return [
        {
          type: "openai",
          config: [],
          secrets: [{ name: "api_key", required: true }],
          rotation: "none",
          harnessAuth: { modelProvider: "openai", loginMode: "api_key" },
        },
      ];
    },
    async registerSource(context) {
      registrations.push(context.source.id);
      return { state: "ready" };
    },
    async sourceStatus() {
      return { state: "ready" };
    },
    async removeSource() {},
    updateSource: unused,
    attachForRevision: unused,
    attachmentStatus: unused,
    withdraw: unused,
  };
  const fixture = await createConsoleAppFixture(t, {
    now: () => new Date(now),
    agentProvisioning: true,
    configurationDriver: new KubernetesConfigurationDriver({
      authentication: { mode: "inCluster" },
    }),
    sandboxDriver: { ...nativeSandboxDriver(), validateWorkspaceSetup() {} },
    credentialGatewayDriver: gateway,
  });
  await fixture.bootstrap();
  fixture.controller.registerDriver(gateway);
  fixture.controller.selectDriver("credential_gateway", gateway.id);
  const namespace = await fixture.createNamespace("Credential Source recovery", { ready: true });
  const root = `/namespaces/${namespace.id}`;
  const sources = root + "/credential-sources";
  const nextSecret = await fixture.createSecret(
    namespace.id,
    "Replacement model key",
    "synthetic-replacement-key",
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const post = (path: string) =>
    page.waitForResponse(
      (r) => r.url() === fixture.origin + path && r.request().method() === "POST",
    );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Start without Preset" }).click();
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  await page.getByLabel("Authentication method").selectOption("api_key");
  await page.getByLabel("Agent name").fill("Source recovery");
  const originalSecret = await enterManualModel(page, "synthetic-original-model-key", "gpt-5");
  assert.ok(originalSecret);
  const picker = page.getByLabel("API key Secret", { exact: true });

  // Registration and removal use the controller. Only the durable job responses are simulated.
  const firstJob = provisioningJob(namespace.id, "work_source_original");
  const first = await routeProvisioningJob(page, fixture, firstJob, [firstJob.failed()]);
  const submit = async () => {
    const registered = post(sources);
    const admission = await submitCreateAgent(page, fixture, namespace.id, {
      path: "agents/provision",
      status: 202,
    });
    const response = await registered;
    assert.equal(response.status(), 201);
    const result: unknown = await response.json();
    assert.ok(Check(CredentialSourceResponse, result));
    assert.equal(result.data.state, "ready");
    const plan: ProvisionAgentBody = admission.request().postDataJSON();
    assert.deepEqual(plan.harnessAuth, { method: "credential_source", sourceId: result.data.id });
    return { source: result.data, plan };
  };
  const original = await submit();
  assert.deepEqual(original.source.secrets, { api_key: originalSecret.ref });
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  assert.equal(await picker.isDisabled(), true);

  // Move the controller clock past its registration fence before removing the source.
  now += 120_000;
  const sourcePath = `${sources}/${original.source.id}`;
  assert.equal((await fixture.request("DELETE", sourcePath)).status, 204);
  assert.equal((await fixture.request("GET", sourcePath)).status, 404);
  const refusal = `Credential source ${original.source.id}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`;
  const retryPath = firstJob.url + "/retry";
  await page.route(fixture.origin + retryPath, (route) =>
    route.fulfill(apiErrorResponse(409, "RESOURCE_CONFLICT", refusal)),
  );
  const refused = post(retryPath);
  await page.getByRole("button", { name: "Retry provisioning request" }).click();
  assert.equal((await refused).status(), 409);
  await page.getByRole("alert").filter({ hasText: refusal }).waitFor();
  await waitForEnabled(picker);
  await selectSecret(page, "API key Secret", nextSecret);
  const nextJob = provisioningJob(namespace.id, "work_source_replacement");
  const next = await routeProvisioningJob(page, fixture, nextJob, [nextJob.failed()]);
  const replacement = await submit();
  assert.notEqual(replacement.source.id, original.source.id);
  assert.deepEqual(registrations, [original.source.id, replacement.source.id]);
  assert.deepEqual(replacement.source.secrets, { api_key: nextSecret.ref });
  assert.notEqual(replacement.plan.requestId, original.plan.requestId);
  assert.deepEqual(replacement.plan, {
    ...original.plan,
    requestId: replacement.plan.requestId,
    harnessAuth: replacement.plan.harnessAuth,
  });
  await page
    .getByText(`${PROVISIONING_NOT_COMPLETED} Retry uses the accepted provisioning job.`)
    .waitFor();
  assert.equal(first.submitted, 1);
  assert.equal(next.submitted, 1);
  assert.equal(pathRequests(requests, "POST", retryPath).length, 1);
  assert.equal(pathRequests(requests, "POST", sources).length, 2);
  assert.equal(pathRequests(requests, "POST", root + "/agents/provision").length, 2);
});
