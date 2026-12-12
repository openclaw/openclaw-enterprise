import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import test from "node:test";
import type { CredentialClientFixture } from "../fixtures/repository-credentials/clients.ts";
import { runNativeGit } from "../fixtures/repository-credentials/clients.ts";
import { runInFixtureContainer } from "../fixtures/repository-credentials/container.ts";
import { run } from "../fixtures/repository-credentials/process.ts";
import { startCredentialServiceFixture } from "../fixtures/repository-credentials/service-fixture.ts";

type RawRequestOptions = { method?: string; headers?: Record<string, string> };

// Stock Git owns the wire body for allowed requests.
function rawRequest(
  fixture: CredentialClientFixture,
  path: string,
  { method = "GET", headers = {} }: RawRequestOptions = {},
) {
  const origin = new URL(fixture.config.gateway.publicOrigin);
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders }>(
    (resolve, reject: (reason: Error) => void) => {
      const outgoing = request(
        {
          hostname: origin.hostname,
          port: origin.port,
          path,
          method,
          ca: fixture.tls.ca,
          headers,
          agent: false,
        },
        (incoming) => {
          incoming.resume();
          incoming.once("end", () =>
            resolve({ status: incoming.statusCode, headers: incoming.headers }),
          );
          incoming.once("error", reject);
        },
      );
      outgoing.setTimeout(10000, () => outgoing.destroy(new Error("fixture request timeout")));
      outgoing.once("error", reject);
      outgoing.end();
    },
  );
}

function assertCold(fixture: CredentialClientFixture) {
  assert.equal(fixture.permits, 0);
  assert.equal(fixture.git.trace.length, 0);
}

if (process.env.REPOSITORY_CREDENTIALS_CONTAINER_CHILD !== "1") {
  test("native Git path composition runs in the controlled container", async (t) => {
    assert.equal(
      await runInFixtureContainer(
        t,
        "tests/integration/repository-credentials-native-paths.test.ts",
      ),
      true,
    );
  });
} else {
  for (const suffix of ["", ".git"]) {
    const spelling = `/FiXtUrE/RePoSiToRy${suffix}`;
    test(`native Git clones, fetches and pushes through ${spelling}`, async (t) => {
      const ref = "refs/heads/caf\u00e9";
      const fixture = await startCredentialServiceFixture(t, { pushRef: ref });
      // Both unauthenticated discovery shapes must challenge before any upstream dispatch.
      for (const service of ["git-upload-pack", "git-receive-pack"]) {
        const response = await rawRequest(fixture, `${spelling}/info/refs?service=${service}`);
        assert.equal(response.status, 401);
        assert.equal(
          response.headers["www-authenticate"],
          'Basic realm="repository-credential-service"',
        );
        assert.equal(response.headers.location, undefined);
        assertCold(fixture);
      }

      const client = await runNativeGit(t, fixture);
      const checkout = join(client.directory, "checkout");
      const remote = `https://github.com${spelling}`;
      await client.git(["clone", remote, checkout]);
      assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "Controlled repository\n");
      assert.equal(
        (
          await client.git(["config", "--get", "remote.origin.url"], { cwd: checkout })
        ).stdout.trim(),
        remote,
      );
      assert.equal(
        (await client.git(["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim(),
        await fixture.git.ref("refs/heads/main"),
      );

      // Change the controlled upstream locally so fetch must transfer a new object.
      const upstream = join(client.directory, "upstream-writer");
      await run("/usr/bin/git", ["clone", fixture.git.bare, upstream]);
      await run("/usr/bin/git", ["config", "user.name", "Fixture"], { cwd: upstream });
      await run("/usr/bin/git", ["config", "user.email", "fixture@example.test"], {
        cwd: upstream,
      });
      await writeFile(join(upstream, "README.md"), "Fetched through the native gateway\n");
      await run("/usr/bin/git", ["commit", "-am", "Advance controlled upstream"], {
        cwd: upstream,
      });
      await run("/usr/bin/git", ["push", "origin", "main"], { cwd: upstream });
      const beforeFetch = fixture.git.trace.length;
      await client.git(["fetch", "origin"], { cwd: checkout });
      assert.equal(
        (await client.git(["rev-parse", "origin/main"], { cwd: checkout })).stdout.trim(),
        await fixture.git.ref("refs/heads/main"),
      );
      assert.equal(
        (await client.git(["show", "origin/main:README.md"], { cwd: checkout })).stdout,
        "Fetched through the native gateway\n",
      );
      assert.ok(
        fixture.git.trace
          .slice(beforeFetch)
          .some(
            ({ method, path }) =>
              method === "POST" && path === "/fixture/repository.git/git-upload-pack",
          ),
      );
      await client.git(["merge", "--ff-only", "origin/main"], { cwd: checkout });
      await client.git(["config", "user.name", "Agent fixture"], { cwd: checkout });
      await client.git(["config", "user.email", "agent@example.test"], { cwd: checkout });
      await writeFile(join(checkout, "native-path.txt"), "Accepted native path push\n");
      await client.git(["add", "native-path.txt"], { cwd: checkout });
      await client.git(["commit", "-m", "Native path fixture"], { cwd: checkout });
      const head = (await client.git(["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
      const beforePush = fixture.git.trace.length;
      await client.git(["push", "origin", `HEAD:${ref}`], { cwd: checkout });
      assert.equal(await fixture.git.ref(ref), head);
      assert.equal(
        (
          await run("/usr/bin/git", ["show", `${ref}:native-path.txt`], {
            cwd: fixture.git.bare,
          })
        ).stdout,
        "Accepted native path push\n",
      );
      assert.deepEqual(
        fixture.git.trace.slice(beforePush).map(({ method, path }) => ({ method, path })),
        [
          { method: "GET", path: "/fixture/repository.git/info/refs" },
          { method: "POST", path: "/fixture/repository.git/git-receive-pack" },
        ],
      );
      assert.ok(
        fixture.git.trace.every(({ path }) =>
          [
            "/fixture/repository.git/info/refs",
            "/fixture/repository.git/git-upload-pack",
            "/fixture/repository.git/git-receive-pack",
          ].includes(path),
        ),
      );
      // The client must also reject the visually identical decomposed spelling.
      const start = fixture.git.trace.length;
      const denied = await client.git(["push", "origin", "HEAD:refs/heads/cafe\u0301"], {
        cwd: checkout,
        allowFailure: true,
      });
      assert.notEqual(denied.code, 0);
      assert.match(denied.stderr, /repository-push-ref-not-allowed/);
      assert.equal(
        fixture.git.trace.slice(start).some((entry) => entry.path.endsWith("/git-receive-pack")),
        false,
      );
      assert.equal(fixture.permits, fixture.git.trace.length);
    });
  }

  test("prepared Git refuses malformed paths and ungranted API routes", async (t) => {
    const fixture = await startCredentialServiceFixture(t);
    const authorization = `Bearer ${fixture.opened.bearer}`;
    // Non-Git shapes use the API authentication scheme; the real planner must still deny them.
    for (const [path, options] of [
      ["/FiXtUrE/%52ePoSiToRy/info/refs?service=git-upload-pack", {}],
      ["/FiXtUrE/../fixture/repository/info/refs?service=git-upload-pack", {}],
      ["/prefix/FiXtUrE/RePoSiToRy/info/refs?service=git-upload-pack", {}],
      ["/FiXtUrE/RePoSiToRy/info/refs?service=git-upload-pack&service=git-upload-pack", {}],
      ["/FiXtUrE/RePoSiToRy/info/refs?service=git-upload-pack", { method: "POST" }],
      ["/FiXtUrE/RePoSiToRy/git-upload-pack", { method: "GET" }],
      [
        "/FiXtUrE/RePoSiToRy/git-upload-pack",
        { method: "POST", headers: { "content-type": "application/json" } },
      ],
      ["/repos/fixture/repository", {}],
      ["/repos/FiXtUrE/RePoSiToRy", {}],
      ["/repos/fixture/repository.git", {}],
    ] satisfies [string, RawRequestOptions][]) {
      const response = await rawRequest(fixture, path, {
        ...options,
        headers: { ...options.headers, authorization },
      });
      assert.equal(response.status, 400, path);
      assertCold(fixture);
    }
  });
}
