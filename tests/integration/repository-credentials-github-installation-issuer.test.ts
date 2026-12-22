import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:https";
import test from "node:test";
import { scheduleTokenServiceMaintenance } from "../../apps/controller/src/composition/token-service.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { preparationIssuerAuthority } from "../../apps/controller/src/drivers/repo/github/access/origin.ts";
import { GitHubBotIdentityCache } from "../../apps/controller/src/drivers/repo/github/commit-identity.ts";
import type { GitHubPreparationAdmission } from "../../apps/controller/src/drivers/repo/github/access/prepared-contracts.ts";
import { createGitHubPreparationOwner } from "../../apps/controller/src/drivers/repo/github/access/prepared-owner.ts";
import type { GitHubPreparationDiagnostic } from "../../apps/controller/src/drivers/repo/github/access/provider-diagnostics.ts";
import {
  createGitHubAppSourceIssuer,
  GitHubTokenRefusedError,
} from "../../apps/controller/src/connections/github-app-issuer.ts";
import { createOccLogger, emitOccLogEvent } from "../../apps/controller/src/logging.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { createPreparedStore } from "../fixtures/repository-credentials/github/prepared-store.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";

function assertCredentialMatches(actual: Uint8Array | undefined, expected: string | undefined) {
  assert.equal(
    actual === undefined
      ? expected === undefined
      : expected !== undefined && Buffer.compare(actual, Buffer.from(expected)) === 0,
    true,
    "credential material mismatch",
  );
}

test("GitHub commit identity verifies the App and bot without sending the JWT to the public lookup", async (t) => {
  const tls = await createTlsMaterial(t);
  let app = '{"id":79.000000000000001,"slug":"review-tools"}';
  const bot = { login: "review-tools[bot]", type: "Bot", id: 9301 };
  let account = JSON.stringify(bot);
  let status = 200;
  const requests: string[] = [];
  const server = createServer(tls, (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/app") {
      assert(req.headers.authorization === "Bearer synthetic-app-authorization");
      res.end(app);
      return;
    }
    assert(!req.headers.authorization, "public user request leaked the App JWT");
    if (status === 302 && req.url !== "/redirected") {
      res.writeHead(status, { location: "/redirected" }).end();
      return;
    }
    res.writeHead(status).end(account);
  });
  const apiOrigin = await listen(t, server);
  const issuer = createGitHubAppSourceIssuer({ apiOrigin, ca: tls.ca });
  const cache = new GitHubBotIdentityCache(issuer);
  const lookup = (appId = "79", identities = cache) =>
    identities.resolve(appId, t.signal, (useJwt) => useJwt("synthetic-app-authorization"));

  // Both wire values round to valid integers in JavaScript. Neither may populate the cache.
  await assert.rejects(lookup(), /App identity could not be verified/);
  assert.deepEqual(requests, ["GET /app"]);
  app = JSON.stringify({ id: 79, slug: "review-tools", name: "Display name" });
  account = '{"login":"review-tools[bot]","type":"Bot","id":9301.0000000000000001}';
  await assert.rejects(lookup(), /bot identity could not be verified/);
  account = JSON.stringify(bot);
  requests.length = 0;
  const expected = {
    name: "review-tools[bot]",
    email: "9301+review-tools[bot]@users.noreply.github.com",
  };
  const verifiedRequests = ["GET /app", "GET /users/review-tools%5Bbot%5D"];
  // Concurrent launches and later launches with this owner share one lookup.
  assert.deepEqual(await Promise.all([lookup(), lookup()]), [expected, expected]);
  assert.deepEqual(await lookup(), expected);
  assert.deepEqual(requests, verifiedRequests);

  // Another App on this origin must verify its own identity, even after failed attempts.
  app = JSON.stringify({ id: 91, slug: "other-tools" });
  const otherBot = { ...bot, login: "other-tools[bot]", id: 9302 };
  const otherLookup = () => lookup("91");
  for (const invalid of [
    { ...otherBot, login: "someone-else[bot]" },
    { ...otherBot, type: "User" },
    { ...otherBot, id: 0 },
    { ...otherBot, id: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    account = JSON.stringify(invalid);
    await assert.rejects(otherLookup(), /bot identity could not be verified/);
  }
  account = JSON.stringify(otherBot);
  status = 429;
  requests.length = 0;
  await assert.rejects(otherLookup(), /bot identity could not be verified/);
  assert.deepEqual(requests, ["GET /app", "GET /users/other-tools%5Bbot%5D"]);
  status = 302;
  await assert.rejects(otherLookup(), /bot identity could not be verified/);
  assert(!requests.includes("GET /redirected"));
  requests.length = 0;
  app = JSON.stringify({ id: 79, slug: "other-tools" });
  await assert.rejects(otherLookup(), /App identity could not be verified/);
  app = JSON.stringify({ id: 91, slug: "malformed\n[include]" });
  await assert.rejects(otherLookup(), /App slug is invalid/);
  assert.deepEqual(requests, ["GET /app", "GET /app"]);
  status = 200;
  app = JSON.stringify({ id: 91, slug: "other-tools" });
  const otherIdentity = await otherLookup();
  assert.equal(otherIdentity.email, "9302+other-tools[bot]@users.noreply.github.com");
  assert.deepEqual(await lookup(), expected);

  // The same App ID on a second GitHub origin must not inherit the first bot.
  app = JSON.stringify({ id: 79, slug: "other-tools" });
  const otherOrigin = await listen(
    t,
    createServer(tls, (req, res) => {
      res.end(req.url === "/app" ? app : account);
    }),
  );
  const otherIssuer = createGitHubAppSourceIssuer({ apiOrigin: otherOrigin, ca: tls.ca });
  assert.deepEqual(await lookup("79", new GitHubBotIdentityCache(otherIssuer)), otherIdentity);
  assert.deepEqual(await lookup(), expected);

  // A signer that outlives the launch timeout must not block a retry or publish a late result.
  requests.length = 0;
  const restarted = new GitHubBotIdentityCache(issuer);
  const deadline = new AbortController();
  const signing = Promise.withResolvers<string>();
  const late = restarted.resolve("79", deadline.signal, async (useJwt) =>
    useJwt(await signing.promise),
  );
  deadline.abort();
  assert.deepEqual(await lookup("79", restarted), otherIdentity);
  signing.resolve("synthetic-app-authorization");
  await assert.rejects(late, { name: "AbortError" });
  assert.deepEqual(requests, ["GET /app", "GET /users/other-tools%5Bbot%5D"]);
});

test("prepared issuer inherits the installation only for its explicit grant; unusable replies stay in custody", async (t) => {
  const tls = await createTlsMaterial(t);
  const clock = createControlledClock();
  const requests: string[] = [];
  let response: Record<string, unknown>;
  let onTcpConnect = () => {};
  const server = createServer(tls, async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/app/installations/91374/access_tokens");
    assert(
      req.headers.authorization === "Bearer synthetic-app-authorization",
      "unexpected issuer authorization",
    );
    assert.equal(req.headers["content-type"], "application/json");
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    assert.equal(Number(req.headers["content-length"]), Buffer.byteLength(body));
    requests.push(body);
    res.writeHead(201).end(JSON.stringify(response));
  }).on("connection", () => onTcpConnect());
  const origin = await listen(t, server);
  const issuerAuthority = preparationIssuerAuthority(origin, tls.ca);
  const grant = {
    id: "prepared-grant",
    isolationId: "team",
    appId: "3217",
    installationId: "91374",
  };
  const repository = { id: 5321, full_name: "test-org/repo" };
  const installed = { metadata: "read", contents: "write", issues: "write", deployments: "read" };
  const draft = { metadata: "read", contents: "write", pull_requests: "write" };

  async function issue(
    scope: GitHubPreparationAdmission["grant"],
    reply: Record<string, unknown>,
    body: string | undefined,
    usable: boolean,
    connectionRefused = false,
  ) {
    const token = "synthetic-installation-token-" + requests.length;
    response = { token, expires_at: new Date(clock.wallNow() + 3_600_000).toISOString(), ...reply };
    const admission: GitHubPreparationAdmission = {
      familyId: "family",
      generation: 1,
      ownerEpoch: 1,
      inputVersion: "issuer-key-version",
      issuerAuthority,
      grant: scope,
    };
    const store = createPreparedStore(admission).connect();
    let signingKeyCurrent = true;
    const diagnostics: GitHubPreparationDiagnostic[] = [];
    const logged: Record<string, unknown>[] = [];
    const logger = createOccLogger({
      component: "issuer-test",
      destination: {
        write(chunk) {
          logged.push(JSON.parse(String(chunk)));
        },
      },
    });
    if (body === undefined && !connectionRefused) {
      onTcpConnect = () => {
        signingKeyCurrent = false;
      };
    }
    const owner = createGitHubPreparationOwner({
      admission,
      store,
      clock,
      apiOrigin: origin,
      ca: tls.ca,
      minimumValidityMs: 10_000,
      renewBeforeMs: 120_000,
      getKey: async () => ({
        kind: "github-app",
        close() {},
        withJwt: (send) => send("synthetic-app-authorization", () => assert(signingKeyCurrent)),
      }),
      observe(diagnostic) {
        diagnostics.push(diagnostic);
        const { error, ...fields } = diagnostic;
        emitOccLogEvent(logger, {
          event: "worker.error",
          code: "PREPARED_GITHUB_ISSUANCE_DIAGNOSTIC",
          ...fields,
          ...(error ? { errorClass: error } : {}),
        });
        // A broken log sink must not change issuance, its result or cleanup custody.
        throw new Error("sentinel-diagnostic-sink-secret");
      },
    });
    const bounds = { signal: t.signal, deadlineMonoMs: 30_000 };
    const count = requests.length;
    assert.equal(await owner.run("attempt", bounds), usable ? "committed" : "quarantined");
    assert.equal(diagnostics.length, 1);
    const [diagnostic] = diagnostics;
    assert(diagnostic);
    assert.equal(diagnostic.attemptId, "attempt");
    assert.equal(diagnostic.publication, usable ? "committed" : "quarantined");
    assert.equal(diagnostic.requestEndCalled, body !== undefined);
    assert.equal(logged[0]?.attemptId, "attempt");
    assert.equal(logged[0]?.requestEndCalled, body !== undefined);
    assert.equal(logged[0]?.publication, diagnostic.publication);
    assert.equal(logged[0]?.firstFailureStage, diagnostic.firstFailureStage);
    const serialized = JSON.stringify({ diagnostic, logged });
    for (const secret of [
      token,
      "synthetic-app-authorization",
      "sentinel-diagnostic-sink-secret",
      "PRIVATE KEY",
    ]) {
      assert.equal(serialized.includes(secret), false);
    }
    if (body === undefined) {
      // The signing authority changed after TCP connect, before the HTTPS request could start.
      assert.equal(signingKeyCurrent, connectionRefused);
      assert.equal(requests.length, count);
      assert.equal(
        diagnostic.firstFailureStage,
        connectionRefused ? "request-created" : "tls-ready",
      );
      assert.equal(diagnostic.error, connectionRefused ? "connection-refused" : "signer-fenced");
      assert.equal(diagnostic.httpStatus, undefined);
      assert.equal(await owner.run("replacement-attempt", bounds), "blocked");
      assert.equal(requests.length, count);
      onTcpConnect = () => {};
      return;
    }
    assert.deepEqual(requests.slice(count), [body]);
    assert.equal(diagnostic.httpStatus, 201);
    assert.equal(diagnostic.responseComplete, true);
    assert.equal(diagnostic.candidateIdentified, true);
    assert.equal(diagnostic.firstFailureStage, usable ? undefined : "validation");
    await store.readCurrent("family", (row) => {
      assert(row);
      if (usable) {
        assert(row.committed);
        assertCredentialMatches(row.committed.bytes, token);
        assert.deepEqual(row.committed.admission.grant, scope);
      } else {
        assert(row.committed === undefined);
        const [attempt] = row.attempts;
        assert(attempt);
        assert.equal(attempt.state, "quarantined");
        assertCredentialMatches(attempt.candidate, token);
      }
    });
    // A contradictory response can still represent a real issue. Do not mint a replacement.
    assert.equal(await owner.run(usable ? "attempt" : "another-attempt", bounds), "blocked");
    assert.equal(requests.length, count + 1);
  }

  const installation = { ...grant, profile: "github-installation" } as const;
  const all = { permissions: installed, repository_selection: "all" };
  const selected = { ...all, repository_selection: "selected" };
  // GitHub's 201 schema requires only token and expires_at. The empty POST selected inheritance;
  // omitted response metadata must not be mistaken for either an all-repository or a selected list.
  await issue(installation, {}, "{}", true);
  await issue(installation, { permissions: installed }, "{}", true);
  await issue(installation, { repository_selection: "selected" }, "{}", true);
  await issue(installation, all, "{}", true);
  await issue(installation, all, undefined, false);
  await issue(installation, selected, "{}", true);
  await issue(installation, { ...selected, repositories: [repository] }, "{}", true);
  for (const malformed of [
    { repository_selection: null },
    { repository_selection: "unspecified" },
    { permissions: null },
    { repositories: null },
    { permissions: { issues: "unrecognized-level" } },
    { repositories: [repository, repository] },
    { repositories: [repository, { ...repository, id: 5322 }] },
    { expires_at: new Date(clock.wallNow() + 65_000).toISOString() }, // below skew + use floor
    { expires_at: new Date(clock.wallNow() + 7_200_000).toISOString() }, // beyond provider lifetime
  ]) {
    await issue(installation, { ...selected, ...malformed }, "{}", false);
  }

  const narrow = {
    ...grant,
    profile: "git-ref-draft-pr",
    repositoryId: "5321",
    repository: repository.full_name,
  } as const;
  const narrowed = { ...selected, repositories: [repository], permissions: draft };
  const narrowBody =
    '{"repository_ids":[5321],"permissions":{"contents":"write","metadata":"read","pull_requests":"write"}}';
  await issue(narrow, narrowed, narrowBody, true);
  // App IDs sign as strings. The legacy issuer accepts a decimal ID beyond JavaScript's safe
  // integer range because only the repository ID is numeric in the selected issuance body.
  await issue({ ...narrow, appId: "12345678901234567890" }, narrowed, narrowBody, true);
  // Both grants use the real issuer path and mint exactly the same effective provider scope.
  await issue(
    {
      id: "independent-grant",
      isolationId: "another-agent",
      appId: grant.appId,
      installationId: grant.installationId,
      profile: "github-repository",
      repositories: [{ repositoryId: "5321", repository: repository.full_name }],
      permissions: { pull_requests: "write", metadata: "read", contents: "write" },
    },
    narrowed,
    narrowBody,
    true,
  );
  await issue(narrow, {}, narrowBody, false);
  await issue(narrow, { ...narrowed, repository_selection: "all" }, narrowBody, false);
  await issue(narrow, { ...narrowed, permissions: installed }, narrowBody, false);

  // Corrupt persisted input must not turn a repository or permission constraint into an unscoped POST.
  const count = requests.length;
  for (const override of [
    { repositoryId: "5321" },
    { pushRef: "refs/heads/review" },
    { permissions: draft },
  ]) {
    await assert.rejects(
      issue({ ...installation, ...override } as typeof installation, all, "{}", true),
      /invalid-provider-scope/,
    );
  }
  assert.equal(requests.length, count);
  // Refuse a real TCP connection after the fixture listener closes. No HTTP request or
  // replacement may follow, and the diagnostic must distinguish this from a TLS fence.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await issue(installation, all, undefined, false, true);
});

test("background issuer records definite non-issuance only for unambiguous token-free refusals", async (t) => {
  const tls = await createTlsMaterial(t);
  const clock = createControlledClock();
  let status = 401;
  let body = "";
  let requests = 0;
  const origin = await listen(
    t,
    createServer(tls, async (req, res) => {
      for await (const _chunk of req) {
        // Consume the request before returning the selected issuer response.
      }
      requests++;
      res.writeHead(status, { "content-type": "application/json" }).end(body);
    }),
  );
  const admission: GitHubPreparationAdmission = {
    familyId: "refusal-family",
    generation: 1,
    ownerEpoch: 1,
    inputVersion: "issuer-key-version",
    issuerAuthority: preparationIssuerAuthority(origin, tls.ca),
    grant: {
      id: "refusal-grant",
      isolationId: "team",
      appId: "3217",
      installationId: "91374",
      profile: "github-installation",
    },
  };
  const token = "synthetic-cleanup-token";
  const replies = [
    { name: "token-free", body: '{"message":"sentinel-provider-response-secret"}' },
    { name: "null token", body: '{"token":null}' },
    { name: "empty token", body: '{"token":""}' },
    { name: "identified token", body: JSON.stringify({ token }), candidate: token },
    {
      name: "duplicate top-level token",
      body: `{"token":"${token}","token":"${token}"}`,
    },
    {
      name: "escaped duplicate token",
      body: String.raw`{"token":"${token}","to\u006ben":"${token}"}`,
    },
    {
      name: "nested ambiguity with one token",
      body: `{"token":"${token}","permissions":{"contents":"read","contents":"write"}}`,
      candidate: token,
    },
    { name: "token-free ambiguity", body: '{"message":"refused","message":"unknown"}' },
    { name: "malformed", body: '{"message":' },
  ];
  // Exercise each status with an unambiguous refusal, then each ambiguous body at a refusal status.
  const statuses = [
    [200, false],
    [201, false],
    [401, true],
    [403, true],
    [404, true],
    [422, true],
    [500, false],
  ] as const;
  const cases = [
    ...statuses.map(([status, notIssued]) => ({ status, reply: replies[0]!, notIssued })),
    ...replies.slice(1).map((reply) => ({ status: 401, reply, notIssued: false })),
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.status}: ${scenario.reply.name}`, async () => {
      const { reply } = scenario;
      status = scenario.status;
      body = reply.body;
      const store = createPreparedStore(admission).connect();
      const diagnostics: GitHubPreparationDiagnostic[] = [];
      const owner = createGitHubPreparationOwner({
        admission,
        store,
        clock,
        apiOrigin: origin,
        ca: tls.ca,
        minimumValidityMs: 10_000,
        renewBeforeMs: 120_000,
        getKey: async () => ({
          kind: "github-app",
          close() {},
          withJwt: (send) => send("synthetic-app-authorization", () => {}),
        }),
        observe: (diagnostic) => diagnostics.push(diagnostic),
      });
      const before = requests;
      const bounds = { signal: t.signal, deadlineMonoMs: 30_000 };
      assert.equal(await owner.run("original-attempt", bounds), "quarantined");
      assert.equal(requests, before + 1);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0]?.firstFailureStage, "validation");
      assert.equal(diagnostics[0]?.httpStatus, status);
      assert.equal(diagnostics[0]?.responseComplete, true);
      assert.equal(diagnostics[0]?.candidateIdentified, reply.candidate !== undefined);
      for (const secret of [
        token,
        "synthetic-app-authorization",
        "sentinel-provider-response-secret",
      ]) {
        assert.equal(JSON.stringify(diagnostics).includes(secret), false);
      }
      await store.readCurrent(admission.familyId, (row) => {
        assert(row);
        assert(row.committed === undefined);
        assert.equal(row.attempts.length, 1);
        const [attempt] = row.attempts;
        assert(attempt);
        assert.equal(attempt.id, "original-attempt");
        assert.deepEqual(attempt.admission, admission);
        assert.equal(attempt.state, "quarantined");
        assertCredentialMatches(attempt.candidate, reply.candidate);
        assert.equal(attempt.notIssued === true, scenario.notIssued);
      });
      assert.equal(await owner.run("replacement-attempt", bounds), "blocked");
      assert.equal(requests, before + 1);
    });
  }
});

test("GitHub App Source rejects and revokes Actions tokens for a transferred repository or an elevated permission", async (t) => {
  const tls = await createTlsMaterial(t);
  const clock = createControlledClock();
  const repository = { repositoryId: "5321", repository: "test-org/repo" };
  const permissions = { metadata: "read", contents: "read", actions: "read" } as const;
  const scope = { appId: "3217", installationId: "91374", repositories: [repository], permissions };
  let fullName = repository.repository;
  let actions: "read" | "write" = "read";
  let candidate = "approved-candidate";
  let status = 201;
  let message = "refused";
  let headers: Record<string, string> = {};
  const requests: string[] = [];
  const server = createServer(tls, async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (status !== 201) {
      res.writeHead(status, headers).end(JSON.stringify({ message }));
      return;
    }
    if (req.method === "DELETE") {
      assert(req.headers.authorization === `Bearer ${candidate}`, "wrong token revoked");
      res.writeHead(204).end();
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    assert.deepEqual(JSON.parse(body), { repository_ids: [5321], permissions });
    res.writeHead(201).end(
      JSON.stringify({
        token: candidate,
        expires_at: new Date(clock.wallNow() + 3_600_000).toISOString(),
        repository_selection: "selected",
        repositories: [{ id: 5321, full_name: fullName }],
        permissions: { ...permissions, actions },
      }),
    );
  });
  const apiOrigin = await listen(t, server);
  const issuer = createGitHubAppSourceIssuer({ apiOrigin, ca: tls.ca, clock });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const mint = () => issuer.mintInstallationToken(scope, key, t.signal);
  const approved = await mint();
  assert.equal(approved.disposition, "mint");
  assert.deepEqual(approved.repositories, [repository]);

  // A transfer preserves the numeric ID, so the returned full name must also match the saved grant.
  fullName = "new-owner/repo";
  candidate = "transferred-candidate";
  await assert.rejects(mint(), /GitHub did not issue a usable installation token/);
  // Even with the approved repository and the same permission names, write exceeds read.
  fullName = repository.repository;
  actions = "write";
  candidate = "elevated-candidate";
  await assert.rejects(mint(), /GitHub did not issue a usable installation token/);
  // A plain refusal leaves time for a retry in the 45-second renewal window.
  // GitHub throttles without a deadline require at least a minute.
  // An outage stays an ordinary failure for the next scan.
  const reset = (seconds: number) => String(Math.floor(clock.wallNow() / 1000) + seconds);
  const waits: [number, string, Record<string, string>, number | undefined][] = [
    [422, "refused", {}, 30_000],
    [403, "Resource not accessible by integration", {}, 30_000],
    [429, "refused", {}, 60_000],
    [403, "refused", { "x-ratelimit-remaining": "0" }, 60_000],
    [429, "refused", { "retry-after": "7" }, 7_000],
    [403, "refused", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset(120) }, 120_000],
    [403, "refused", { "retry-after": "90" }, 90_000],
    [
      403,
      "refused",
      { "retry-after": "90", "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset(120) },
      120_000,
    ],
    [403, "You have exceeded a secondary rate limit.", {}, 60_000],
    [429, "refused", { "retry-after": "86400" }, 3_600_000],
    [503, "refused", { "retry-after": "7" }, undefined],
  ];
  for (const [code, text, replyHeaders, expected] of waits) {
    [status, message, headers] = [code, text, replyHeaders];
    const error = await mint().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof Error, `${code} ${text}`);
    const wait = error instanceof GitHubTokenRefusedError ? error.retryAfterMs : undefined;
    // The quota reset is in whole seconds.
    assert.ok(
      expected === undefined ? wait === undefined : Math.abs(wait! - expected) <= 1_000,
      `${code} ${text}: ${wait}`,
    );
  }
  assert.deepEqual(requests, [
    "POST /app/installations/91374/access_tokens",
    "POST /app/installations/91374/access_tokens",
    "DELETE /installation/token",
    "POST /app/installations/91374/access_tokens",
    "DELETE /installation/token",
    ...waits.map(() => "POST /app/installations/91374/access_tokens"),
  ]);
});

test("scheduled renewal logs each failed Source with its Namespace and Source IDs", async (t) => {
  const namespaceId = `ns_${randomUUID()}`;
  const renewal = `cs_${randomUUID()}`;
  const accessToken = `cs_${randomUUID()}`;
  const delivery = `cs_${randomUUID()}`;
  const firstPass = Promise.withResolvers<void>();
  const owner = Object.assign(Object.create(OCCTokenServiceDriver.prototype), {
    maintainGitSources: async () => {
      // The loop logs this result before the next timer phase.
      setImmediate(firstPass.resolve);
      const failures = [
        { id: renewal, namespaceId, delivery: false },
        { id: delivery, namespaceId, delivery: true },
      ];
      return { cursor: undefined, failed: true, deliveryFailed: true, failures };
    },
    maintainAccessTokenSources: async () => ({
      cursor: undefined,
      failed: true,
      deliveryFailed: false,
      failures: [{ id: accessToken, namespaceId, delivery: false }],
    }),
  }) as OCCTokenServiceDriver;
  const hooks: (() => Promise<void>)[] = [];
  const app = { addHook: (_name: string, hook: () => Promise<void>) => hooks.push(hook) };
  const controller = { cleanupDeploymentSources: async () => undefined };
  const logged: Record<string, unknown>[] = [];
  const logger = createOccLogger({
    component: "renewal-test",
    destination: { write: (chunk) => logged.push(JSON.parse(String(chunk))) },
  });
  type Schedule = Parameters<typeof scheduleTokenServiceMaintenance>;
  const stop = scheduleTokenServiceMaintenance(
    app as unknown as Schedule[0],
    owner,
    controller as unknown as Schedule[2],
    logger,
  );
  t.after(stop);
  await hooks[0]!();
  await firstPass.promise;
  await stop();
  const failures = (name: string) =>
    logged
      .filter(({ event }) => event === name)
      .map(({ code, namespaceId: ns, credentialSourceId }) => [code, ns, credentialSourceId]);
  assert.deepEqual(failures("git-source.maintenance-failed"), [
    ["GIT_SOURCE_RENEWAL_FAILED", namespaceId, renewal],
    ["CREDENTIAL_DELIVERY_FAILED", namespaceId, delivery],
  ]);
  assert.deepEqual(failures("access-token.maintenance-failed"), [
    ["ACCESS_TOKEN_RENEWAL_FAILED", namespaceId, accessToken],
  ]);
});
