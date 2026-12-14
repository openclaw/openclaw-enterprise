import test from "node:test";
import assert from "node:assert/strict";
import { parseInstallationTokenResponse } from "../../apps/controller/src/drivers/repo/github/access/installation-token-response.ts";
import { parseUnambiguousJson } from "../../apps/controller/src/drivers/json-members.ts";
import { createGitHubPlanningFixture } from "../fixtures/repository-credentials/planning.ts";
import { requestHead } from "../fixtures/repository-credentials/request-head.ts";

import type { RequestHead } from "../../apps/controller/src/drivers/repo/access/backend-contracts.ts";
import { providerTransportCase } from "./repository-credentials-github-transport-case.ts";

test("gateway authentication preserves canonical syntax, token bounds and route-specific challenges", async (t) => {
  const { factory } = await createGitHubPlanningFixture(t);
  const git = requestHead("GET", "/fixture/repository.git/info/refs?service=git-upload-pack");
  const api = requestHead("GET", "/repos/fixture/repository");
  const bearer = "a".repeat(43);
  const basic = (token: string, username = "gateway-session") =>
    `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
  const canonical = basic(bearer);
  for (const { name, head, authorization, expected } of [
    { name: "minimum Basic token", head: git, authorization: canonical, expected: bearer },
    {
      name: "maximum Basic token and mixed-case scheme",
      head: git,
      authorization: basic("_".repeat(256)).replace("Basic", "bAsIc"),
      expected: "_".repeat(256),
    },
    { name: "API token scheme", head: api, authorization: `token ${bearer}`, expected: bearer },
    {
      name: "API bearer scheme",
      head: api,
      authorization: `bEaReR ${bearer}`,
      expected: bearer,
    },
    {
      name: "maximum API token",
      head: api,
      authorization: `Bearer ${"_".repeat(256)}`,
      expected: "_".repeat(256),
    },
  ]) {
    await t.test(name, () => {
      assert.equal(factory.parseAuthentication(head, authorization), expected);
    });
  }
  const denied = { kind: "denied", status: 401, code: "invalid-credential" };
  for (const { name, head, authorization } of [
    { name: "missing Basic padding", head: git, authorization: canonical.slice(0, -1) },
    {
      name: "noncanonical Basic padding bits",
      head: git,
      authorization: `${canonical.slice(0, -2)}F=`,
    },
    { name: "wrong Basic username", head: git, authorization: basic(bearer, "other") },
    { name: "short Basic token", head: git, authorization: basic("a".repeat(42)) },
    { name: "long Basic token", head: git, authorization: basic("a".repeat(257)) },
    { name: "invalid Basic token characters", head: git, authorization: basic(`${bearer}:x`) },
    { name: "non-ASCII Basic token", head: git, authorization: basic(`${bearer}é`) },
    { name: "API scheme on Git route", head: git, authorization: `Bearer ${bearer}` },
    { name: "Basic scheme on API route", head: api, authorization: canonical },
    { name: "short API token", head: api, authorization: `Bearer ${"a".repeat(42)}` },
    { name: "long API token", head: api, authorization: `Bearer ${"a".repeat(257)}` },
    { name: "extra API whitespace", head: api, authorization: `Bearer  ${bearer}` },
    { name: "invalid API token characters", head: api, authorization: `token ${bearer}=` },
    { name: "oversized header", head: git, authorization: `Basic ${"A".repeat(4096)}` },
    { name: "absent authorization", head: git, authorization: undefined },
    { name: "non-string authorization", head: api, authorization: [bearer] },
  ]) {
    await t.test(`denies ${name}`, () => {
      // Exercise raw headers rejected by the Driver even when the caller bypasses its type.
      // @ts-expect-error Deliberately absent or non-string authorization.
      assert.deepEqual(factory.parseAuthentication(head, authorization), denied);
    });
  }
  assert.deepEqual(factory.unauthenticated(git), {
    kind: "challenge",
    realm: "repository-credential-service",
  });
  for (const head of [
    api,
    requestHead("GET", "/other/repository.git/info/refs?service=git-upload-pack"),
    requestHead("GET", "/fixture/repository.git/info/refs?service=unknown"),
  ]) {
    assert.deepEqual(factory.unauthenticated(head), denied);
  }
});
test("Git endpoint spellings share authentication and canonical request plans", async (t) => {
  const { factory, plan: planRequest } = await createGitHubPlanningFixture(t);
  const bearer = "a".repeat(43);
  const authorization = `Basic ${Buffer.from(`gateway-session:${bearer}`).toString("base64")}`;
  for (const repository of ["fixture/repository", "FiXtUrE/RePoSiToRy", "FiXtUrE/RePoSiToRy.git"]) {
    for (const service of ["upload", "receive"]) {
      for (const method of ["GET", "POST"]) {
        await t.test(`${method} ${repository} ${service}-pack`, () => {
          const endpoint =
            method === "GET" ? `info/refs?service=git-${service}-pack` : `git-${service}-pack`;
          const head = requestHead(method, `/${repository}/${endpoint}`, {
            "content-type": `application/x-git-${service}-pack-request`,
            "git-protocol": "version=2",
          });
          assert.equal(factory.unauthenticated(head).kind, "challenge");
          assert.equal(factory.parseAuthentication(head, authorization), bearer);
          const plan = planRequest(head);
          assert.ok(!("kind" in plan));
          assert.equal(plan.origin, "https://github.com");
          assert.equal(plan.target, `/fixture/repository.git/${endpoint}`);
          assert.equal(plan.method, method);
          assert.equal(plan.effect, service === "receive" ? "write" : "read");
          const rpcCategory = service === "receive" ? "git-push" : "git-fetch";
          assert.equal(plan.category, method === "GET" ? "git-discovery" : rpcCategory);
        });
      }
    }
  }
});

test("Git normalization refuses malformed endpoints before dispatch", async (t) => {
  const { factory, plan } = await createGitHubPlanningFixture(t);
  const discoveryPath = "/FiXtUrE/RePoSiToRy/info/refs";
  const discovery = `${discoveryPath}?service=git-upload-pack`;
  const upload = "/FiXtUrE/RePoSiToRy/git-upload-pack";
  const headers = { "content-type": "application/x-git-upload-pack-request" };
  const malformedRequests: [name: string, head: RequestHead][] = [
    ["owner prefix", requestHead("GET", discovery.replace("FiXtUrE", "FiXtUrE-other"))],
    ["repository prefix", requestHead("GET", discovery.replace("RePoSiToRy", "RePoSiToRy-other"))],
    ["nested suffix", requestHead("GET", discovery.replace("RePoSiToRy", "RePoSiToRy.git.git"))],
    ["escaped character", requestHead("GET", discovery.replace("FiXtUrE", "%46iXtUrE"))],
    ["escaped separator", requestHead("GET", discovery.replace("FiXtUrE/", "FiXtUrE%2f"))],
    ["parent segment", requestHead("GET", discovery.replace("/info", "/../RePoSiToRy/info"))],
    ["dot segment", requestHead("GET", discovery.replace("/info", "/./info"))],
    ["extra separator", requestHead("GET", discovery.replace("/info", "//info"))],
    ["network path", requestHead("GET", `/${discovery}`)],
    ["absolute target", requestHead("GET", `https://github.com${discovery}`)],
    ["fragment", requestHead("GET", `${discovery}#fragment`)],
    ["endpoint casing", requestHead("GET", discovery.replace("info/refs", "Info/Refs"))],
    ["extra path", requestHead("GET", discovery.replace("info/refs", "info/refs/extra"))],
    ["discovery method", requestHead("POST", discovery)],
    ["missing service", requestHead("GET", discoveryPath)],
    ["unknown service", requestHead("GET", discovery.replace("git-upload-pack", "other"))],
    ["escaped service", requestHead("GET", discovery.replace("git-upload", "%67it-upload"))],
    ["duplicate query", requestHead("GET", `${discovery}&service=git-upload-pack`)],
    ["extra query", requestHead("GET", `${discovery}&extra=1`)],
    ["RPC method", requestHead("GET", upload, headers)],
    ["RPC query", requestHead("POST", `${upload}?service=git-upload-pack`, headers)],
    ["RPC media", requestHead("POST", upload)],
    [
      "RPC media parameters",
      requestHead("POST", upload, { "content-type": `${headers["content-type"]}; charset=utf-8` }),
    ],
    ["protocol version", requestHead("GET", discovery, { "git-protocol": "version=1" })],
  ];
  for (const [name, head] of malformedRequests) {
    await t.test(`denies ${name}`, () => {
      assert.equal(factory.unauthenticated(head).kind, "denied");
      const basic = `Basic ${Buffer.from(`gateway-session:${"a".repeat(43)}`).toString("base64")}`;
      const authentication = factory.parseAuthentication(head, basic);
      assert.ok(typeof authentication !== "string");
      assert.equal(authentication.kind, "denied");
      assert.deepEqual(plan(head), {
        kind: "denied",
        status: 400,
        code: "unsupported-request",
      });
    });
  }
  for (const path of [
    "/repos/fixture/repository",
    "/repos/FiXtUrE/RePoSiToRy",
    "/repos/fixture/repository.git",
  ]) {
    assert.ok("kind" in plan(requestHead("GET", path)));
  }
});

test("literal .git repository names normalize against the admitted identity", async (t) => {
  const { factory, plan: planRequest } = await createGitHubPlanningFixture(
    t,
    "Fixture/Repository.git",
  );
  for (const repository of ["fixture/repository.git", "FIXTURE/REPOSITORY.GIT.git"]) {
    const head = requestHead("GET", `/${repository}/info/refs?service=git-upload-pack`);
    assert.equal(factory.unauthenticated(head).kind, "challenge");
    const plan = planRequest(head);
    assert.ok(!("kind" in plan));
    assert.equal(plan.target, "/fixture/repository.git.git/info/refs?service=git-upload-pack");
  }
  // A literal suffix is part of this grant's identity; stripping it would select another repository.
  for (const repository of ["fixture/repository", "fixture/repository.git.git.git"]) {
    const head = requestHead("GET", `/${repository}/info/refs?service=git-upload-pack`);
    assert.equal(factory.unauthenticated(head).kind, "denied");
    const plan = planRequest(head);
    assert.ok("kind" in plan);
    assert.equal(plan.kind, "denied");
  }
});

test("GitHub request plans reconstruct headers without forwarding caller credentials", async (t) => {
  const { plan } = await createGitHubPlanningFixture(t);
  const inbound = {
    authorization: "caller-credential",
    cookie: "caller-cookie",
    host: "other.example",
    connection: "keep-alive",
    "content-length": "500",
    "user-agent": "caller-agent",
    "accept-encoding": "gzip",
  };
  const git = plan(
    requestHead("GET", "/fixture/repository.git/info/refs?service=git-upload-pack", {
      ...inbound,
      accept: "application/x-git-upload-pack-advertisement",
      "git-protocol": "version=2",
    }),
  );
  assert.ok(!("kind" in git));
  assert.deepEqual(git.requestHeaders, {
    "user-agent": "openclaw-enterprise-repository-credentials",
    "accept-encoding": "identity",
    "git-protocol": "version=2",
    accept: "application/x-git-upload-pack-advertisement",
  });
  assert.ok(Object.isFrozen(git.requestHeaders));
});
test(
  "provider transport pins destination and exact issuance scope before receiving credentials",
  providerTransportCase,
);
test("installation response parsing separates unique root custody from unambiguous evidence", () => {
  const cases: [input: string | Buffer, token: string | undefined, usable: boolean][] = [
    ['{"token":"owned","permissions":{"contents":"read"}}', "owned", true],
    ['{"token":"owned","permissions":{"contents":"write","contents":"read"}}', "owned", false],
    ['{"token":"owned","permissions":{},"permissions":{}}', "owned", false],
    ['{"token":"owned","unknown":1,"unknown":2}', "owned", false],
    ['{"token":"owned","nested":{"token":"a","token":"b"}}', "owned", false],
    ['{"token":"owned","nested":[{"token":"a","token":"b"}]}', "owned", false],
    ['{"token":"owned","token":"owned"}', undefined, false],
    [String.raw`{"token":"owned","to\u006ben":"other"}`, undefined, false],
    ['{"token":"owned","nested":{"token":"other"}}', "owned", true],
    ['{"token":""}', undefined, true],
    ['{"nested":{"token":"other"}}', undefined, true],
    ['[{"token":"owned"}]', undefined, false],
    ["null", undefined, false],
    ['"owned"', undefined, false],
    ['{"token":"owned",', undefined, false],
    [
      Buffer.concat([
        Buffer.from('{"token":"owned","unknown":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
      undefined,
      false,
    ],
  ];
  for (const [input, token, usable] of cases) {
    const parsed = parseInstallationTokenResponse(
      typeof input === "string" ? Buffer.from(input) : input,
    );
    assert.equal(parsed.token, token);
    assert.equal(parsed.packet !== undefined, usable);
  }
  // The rehomed strict consumer still rejects decoded duplicates at any depth.
  assert.throws(
    () => parseUnambiguousJson(String.raw`{"a":[{"x":1,"\u0078":2}]}`),
    /Ambiguous JSON/,
  );
  assert.deepEqual(parseUnambiguousJson('{"a":{"x":1},"b":{"x":2}}'), { a: { x: 1 }, b: { x: 2 } });
});
