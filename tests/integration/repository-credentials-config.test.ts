import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { readProtectedFile } from "../../apps/controller/src/composition/repository-credentials/protected-file.ts";
import { createTlsMaterial } from "../fixtures/repository-credentials/process.ts";
import { socketDirectory } from "../helpers/socket-directory.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";

test("prepared startup accepts TLS without an App key or provider calls and rejects unsafe material", async (t) => {
  const { checkConfiguration } =
    await import("../../apps/controller/src/composition/repository-credentials/check-config.ts");
  const directory = await temporaryDirectory(t, "repository-configuration-");
  const tls = await createTlsMaterial(t);
  const controlDirectory = await socketDirectory(t, "rcs-config-", {
    longest: "prepared-git-use.sock",
  });
  const key = join(directory, "app.pem");
  const tlsKey = join(directory, "tls.key");
  const cert = join(directory, "tls.crt");
  const file = join(directory, "config.json");
  await writeFile(tlsKey, tls.key, { mode: 0o600 });
  await writeFile(cert, tls.cert, { mode: 0o644 });
  const input = {
    gateway: {
      publicOrigin: "https://credentials.example",
      listen: "127.0.0.1:8443",
      tlsCertFile: cert,
      tlsKeyFile: tlsKey,
      controlSocket: join(controlDirectory, "control.sock"),
    },
    sessionPolicy: {
      maximumDurationSeconds: 172800,
      defaultProfile: "git-write",
      allowedProfiles: ["git-read", "git-write", "git-full"],
    },
    backend: {
      kind: "github-app",
      providerInstanceId: "production",
      configVersion: "1",
      appId: "12345",
      installationId: "41",
      repositoryId: "73",
      repository: "fixture/repository",
      privateKeyFile: key,
    },
  };
  async function save(value: unknown = input) {
    await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  }
  const registryFile = join(directory, "registry.json");
  const registry = {
    version: 1,
    backendId: "github-provider",
    providerInstanceId: "production",
    appId: "12345",
    githubInstallationId: "41",
    maximumDurationSeconds: 172800,
    repositories: [
      {
        repositoryRef: "source",
        repositoryId: "73",
        repository: "fixture/repository",
        namespaces: [{ namespaceId: "namespace-a", profiles: ["git-read", "git-write"] }],
      },
    ],
  };
  const prepared = {
    ...input,
    backend: { kind: "github-prepared-git-registry", backendId: "github-provider", registryFile },
  };
  const preparedRegistry = {
    ...registry,
    repositories: registry.repositories.map((repository) => ({
      ...repository,
      namespaces: [
        {
          namespaceId: "namespace-a",
          profiles: ["git-write"],
          transport: "git-only",
          pushRefAllowlist: ["refs/heads/agent-work"],
        },
      ],
    })),
  };
  await writeFile(registryFile, JSON.stringify(preparedRegistry), { mode: 0o600 });
  // Both removed modes fail before trying to read the nonexistent App key.
  for (const kind of ["github-app", "github-app-registry"]) {
    await save({ ...input, backend: { ...input.backend, kind } });
    await assert.rejects(checkConfiguration(file), /signing gateway retired.*drain accepted work/);
  }
  await save(prepared);
  const summary = await checkConfiguration(file);
  assert.equal(summary.valid, true);
  assert.equal(summary.maximumDurationSeconds, 172800);
  assert.equal(summary.authority, "github-prepared-git-registry");
  assert.equal(JSON.stringify(summary).includes(directory), false);
  const { loadConfiguration } =
    await import("../../apps/controller/src/composition/repository-credentials/config.ts");
  const { createSystemClock } =
    await import("../../apps/controller/src/drivers/repo/access/clock.ts");
  const loaded = await loadConfiguration(file, createSystemClock());
  try {
    assert.equal("repositoryDescriptions" in loaded, false);
    assert.equal("resolve" in loaded.factory, false);
    const { createCredentialService } =
      await import("../fixtures/repository-credentials/service.ts");
    const service = createCredentialService({
      config: loaded.config,
      factory: loaded.factory,
      clock: createSystemClock(),
    });
    assert.throws(() => service.open({ durationSeconds: 30, profile: "git-write" }), {
      message: "INVALID_BINDING",
    });
  } finally {
    loaded.close();
  }
  for (const backend of [
    { ...prepared.backend, privateKeyFile: key },
    { ...prepared.backend, issuer: "https://issuer.example" },
    { ...prepared.backend, socketPath: "relative.sock" },
    { ...prepared.backend, socketPath: join(controlDirectory, "control.sock") },
    { ...prepared.backend, socketPath: join(controlDirectory, "receipt.sock") },
    { ...prepared.backend, socketPath: `/run/${"s".repeat(104)}.sock` },
  ]) {
    await save({ ...prepared, backend });
    await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  }
  await save({
    ...prepared,
    backend: { ...prepared.backend, socketPath: join(controlDirectory, "custom.sock") },
  });
  assert.equal((await checkConfiguration(file)).authority, "github-prepared-git-registry");
  await writeFile(registryFile, JSON.stringify(preparedRegistry), { mode: 0o600 });
  for (const invalid of [
    { ...prepared, backend: { ...prepared.backend, backendId: "another-provider" } },
    { ...prepared, backend: { ...prepared.backend, appId: "12345" } },
    { ...prepared, sessionPolicy: { ...prepared.sessionPolicy, maximumDurationSeconds: 172801 } },
    { ...prepared, backend: { ...prepared.backend, registryFile: key } },
  ]) {
    await save(invalid);
    await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  }
  await writeFile(registryFile, JSON.stringify({ ...preparedRegistry, privateKey: "forbidden" }));
  await save(prepared);
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await writeFile(registryFile, JSON.stringify(preparedRegistry), { mode: 0o600 });
  const registryLink = join(directory, "registry-link.json");
  await symlink(registryFile, registryLink);
  await save({ ...prepared, backend: { ...prepared.backend, registryFile: registryLink } });
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });

  // A writable earlier ancestor can select a different trusted-owned directory
  // without modifying either private configuration file. Reject that ancestry
  // before opening material, even when the immediate parent remains private.
  const shared = join(directory, "shared");
  const active = join(shared, "active");
  const previous = join(shared, "previous");
  const selectedFile = join(active, "config.json");
  await mkdir(shared, { mode: 0o700 });
  for (const [selected, profile] of [
    [active, "git-read"],
    [previous, "git-full"],
  ] as const) {
    await mkdir(selected, { mode: 0o700 });
    await writeFile(
      join(selected, "config.json"),
      JSON.stringify({
        ...prepared,
        sessionPolicy: {
          ...prepared.sessionPolicy,
          defaultProfile: profile,
          allowedProfiles: [profile],
        },
      }),
      { mode: 0o600 },
    );
  }
  assert.deepEqual((await checkConfiguration(selectedFile)).profiles, ["git-read"]);
  await chmod(shared, 0o777);
  await assert.rejects(checkConfiguration(selectedFile), { message: "invalid-configuration" });
  // A sticky directory is trusted only when root owns it. The system temporary
  // ancestor remains supported, but a service-owned writable ancestor cannot
  // gain that exception merely by setting its sticky bit.
  if (process.getuid?.() !== 0) {
    await chmod(shared, 0o1777);
    await assert.rejects(checkConfiguration(selectedFile), { message: "invalid-configuration" });
    await chmod(shared, 0o777);
  }
  await rename(active, join(shared, "retired"));
  await rename(previous, active);
  await assert.rejects(checkConfiguration(selectedFile), { message: "invalid-configuration" });
  await chmod(shared, 0o700);
  assert.deepEqual((await checkConfiguration(selectedFile)).profiles, ["git-full"]);
  // Removed, internal, and registry-only profiles cannot be selected by a service session,
  // even when they are explicitly named in the operator policy.
  for (const profile of [
    "read-write",
    "app-full",
    "metadata-read",
    "git-ref-write",
    "git-ref-draft-pr",
    "github-repository",
  ]) {
    await save({
      ...prepared,
      sessionPolicy: {
        ...prepared.sessionPolicy,
        defaultProfile: profile,
        allowedProfiles: [profile],
      },
    });
    await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" }, profile);
  }
  await save(prepared);
  await chmod(tlsKey, 0o644);
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await chmod(tlsKey, 0o600);
  const link = join(directory, "link.pem");
  await symlink(tlsKey, link);
  await save({ ...prepared, gateway: { ...prepared.gateway, tlsKeyFile: link } });
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await save(prepared);
  await writeFile(tlsKey, "invalid TLS key");
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await writeFile(tlsKey, tls.key);
  await chmod(file, 0o644);
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await chmod(file, 0o600);
  await chmod(directory, 0o777);
  await assert.rejects(checkConfiguration(file), { message: "invalid-configuration" });
  await chmod(directory, 0o700);
});

test("service admission bounds are finite and retain an explicit long-task policy", async () => {
  const { validateServiceConfig } =
    await import("../../apps/controller/src/drivers/repo/access/configuration.ts");
  const input = {
    gateway: {
      publicOrigin: "https://credentials.example",
      listen: "127.0.0.1:8443",
      controlSocket: "/run/credentials/control.sock",
    },
    sessionPolicy: {
      maximumDurationSeconds: 172800,
      defaultProfile: "git-write",
      allowedProfiles: ["git-write"],
    },
  };
  assert.equal(validateServiceConfig(input).sessionPolicy.maximumDurationSeconds, 172800);
  assert.equal(
    validateServiceConfig({ ...input, limits: { exchangeMs: 1000 } }).limits.maxExchangeMs,
    1000,
  );
  assert.equal(
    validateServiceConfig({ ...input, limits: { exchangeMs: 1000, maxExchangeMs: 2000 } }).limits
      .maxExchangeMs,
    2000,
  );
  const defaults = validateServiceConfig(input).limits;
  assert.equal(defaults.gitFetchResponseBytes, 256 * 1024 * 1024);
  assert.equal(defaults.gitFetchFirstHeaderMs, 30000);
  assert.equal(defaults.gitFetchStallMs, 5000);
  assert.equal(defaults.gitFetchExchangeMs, 300000);
  assert.equal(defaults.maxExchangeMs, 300000);
  assert.equal(
    validateServiceConfig({ ...input, limits: { exchangeMs: 1000 } }).limits.gitFetchExchangeMs,
    1000,
  );
  const existing = validateServiceConfig({
    ...input,
    limits: { gitResponseBytes: 4096, stallMs: 2000, firstHeaderMs: 3000 },
  }).limits;
  assert.equal(existing.gitFetchResponseBytes, 4096);
  assert.equal(existing.gitFetchStallMs, 2000);
  assert.equal(existing.gitFetchFirstHeaderMs, 3000);
  const specific = validateServiceConfig({
    ...input,
    limits: {
      gitResponseBytes: 4096,
      gitFetchResponseBytes: 8192,
      stallMs: 2000,
      gitFetchStallMs: 4000,
      firstHeaderMs: 3000,
      gitFetchFirstHeaderMs: 6000,
    },
  }).limits;
  assert.equal(specific.gitFetchResponseBytes, 8192);
  assert.equal(specific.gitFetchStallMs, 4000);
  assert.equal(specific.gitFetchFirstHeaderMs, 6000);
  // The control socket limit is 103 bytes, matching the control client and the Driver schema.
  const socketPath = (bytes: number) => `/run/${"s".repeat(bytes - "/run/.sock".length)}.sock`;
  const longest = socketPath(103);
  assert.equal(Buffer.byteLength(longest), 103);
  assert.equal(
    validateServiceConfig({ ...input, gateway: { ...input.gateway, controlSocket: longest } })
      .gateway.controlSocket,
    longest,
  );
  const multibyte = `/run/${"\u00e9".repeat(50)}.sock`;
  assert.ok(multibyte.length < 103 && Buffer.byteLength(multibyte) > 103);
  // Every guard refuses with the same message, so each input breaks exactly one guard:
  // removing any guard lets its input through.
  const gateway = (patch: Partial<typeof input.gateway>) => ({
    ...input,
    gateway: { ...input.gateway, ...patch },
  });
  const policy = (
    patch: Partial<typeof input.sessionPolicy> | { maximumDurationSeconds: undefined },
  ) => ({
    ...input,
    sessionPolicy: { ...input.sessionPolicy, ...patch },
  });
  const profiles = Array.from({ length: 16 }, (_, index) => `profile-${index}`);
  for (const changed of [
    ...[0, -1, Infinity, NaN].map((exchangeMs) => ({ ...input, limits: { exchangeMs } })),
    { ...input, limits: { providerActions: 2 } },
    { ...input, limits: { unknownLimit: 1 } },
    { ...input, extra: true },
    gateway({ publicOrigin: "https://credentials.example/alias" }),
    gateway({ listen: "127.0.0.1:0" }),
    gateway({ controlSocket: "run/credentials/control.sock" }),
    gateway({ controlSocket: socketPath(104) }),
    gateway({ controlSocket: multibyte }),
    policy({ maximumDurationSeconds: undefined }),
    policy({ maximumDurationSeconds: Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1 }),
    policy({ allowedProfiles: ["git-write", ...profiles] }),
    policy({ allowedProfiles: ["git-write", "git-write"] }),
    policy({ allowedProfiles: ["git-write", "x".repeat(129)] }),
  ]) {
    assert.throws(() => validateServiceConfig(changed), { message: "invalid-configuration" });
  }
  assert.throws(() => validateServiceConfig(null), { message: "invalid-configuration" });
});

test("protected file transfers its candidate only after descriptor cleanup", async (t) => {
  const directory = await temporaryDirectory(t, "protected-file-transfer-");
  const path = join(directory, "input");
  const contents = "protected file fixture";
  await writeFile(path, contents, { mode: 0o600 });

  for (const failure of [undefined, "read", "close"]) {
    await t.test(
      failure ? `${failure} failure disposes owned buffers` : "successful transfer",
      async (t) => {
        const open = fs.open;
        const from = Buffer.from;
        const observed: { scratch?: Buffer; candidate?: Buffer } = {};
        let closed = false;
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
        // Read a real protected file and close the real descriptor. Faults occur at
        // the filesystem boundary; the production reader still owns every buffer.
        t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          const read = handle.read;
          const close = handle.close;
          t.mock.method(
            handle,
            "read",
            new Proxy(read, {
              async apply(target, receiver, args: unknown[]) {
                const [buffer] = args;
                if (Buffer.isBuffer(buffer)) {
                  observed.scratch = buffer;
                }
                const result: unknown = await Reflect.apply(target, receiver, args);
                if (failure === "read" && Buffer.isBuffer(buffer)) {
                  throw new Error("fixture read failed");
                }
                return result;
              },
            }),
          );
          t.mock.method(handle, "close", async () => {
            await close.call(handle);
            closed = true;
            if (failure === "close") {
              throw new Error("fixture close failed");
            }
          });
          return handle;
        });
        t.mock.method(
          Buffer,
          "from",
          new Proxy(from, {
            apply(target, receiver, args: unknown[]) {
              const result: unknown = Reflect.apply(target, receiver, args);
              const [source] = args;
              if (Buffer.isBuffer(source) && source.buffer === observed.scratch?.buffer) {
                assert.ok(Buffer.isBuffer(result));
                observed.candidate = result;
              }
              return result;
            },
          }),
        );
        syncBuiltinESMExports();
        const result = await readProtectedFile(path, 1024);
        assert.equal(closed, true);
        const { scratch, candidate } = observed;
        assert.ok(scratch);
        assert.ok(scratch.every((byte) => byte === 0));
        if (failure) {
          assert.deepEqual(result, { ok: false });
          if (failure === "close") {
            assert.ok(candidate);
            assert.ok(candidate.every((byte) => byte === 0));
          } else {
            assert.equal(candidate, undefined);
          }
        } else {
          assert.ok(result.ok);
          assert.ok(candidate);
          assert.equal(result.bytes, candidate);
          assert.equal(result.bytes.toString(), contents);
          // Successful transfer leaves disposal with the actual caller.
          result.bytes.fill(0);
          assert.ok(candidate.every((byte) => byte === 0));
        }
      },
    );
  }
});
