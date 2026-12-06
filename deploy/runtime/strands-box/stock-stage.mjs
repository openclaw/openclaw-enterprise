import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

function id(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(value);
}

function digest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function envName(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value);
}

function validExpiry(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function normalizeTargetSources(target) {
  if (!id(target?.sourceId) || !id(target?.configurationId)) {
    throw new Error("Invalid stock Strands Box target");
  }
  if (!Array.isArray(target.sources) || target.sources.length === 0) {
    throw new Error("Invalid stock Strands Box target sources");
  }
  const seenSources = new Set();
  const seenCredsd = new Set();
  for (const entry of target.sources) {
    if (
      !entry ||
      !id(entry.sourceId) ||
      seenSources.has(entry.sourceId) ||
      typeof entry.bindingRef !== "string" ||
      !entry.bindingRef.length ||
      !envName(entry.environment) ||
      typeof entry.presentation !== "string" ||
      !entry.presentation.length ||
      typeof entry.rotating !== "boolean" ||
      !Array.isArray(entry.credsd) ||
      entry.credsd.length === 0 ||
      entry.credsd.some((c) => !id(c))
    ) {
      throw new Error("Invalid stock Strands Box source descriptor");
    }
    seenSources.add(entry.sourceId);
    for (const name of entry.credsd) {
      if (seenCredsd.has(name)) {
        throw new Error("Invalid stock Strands Box source descriptor");
      }
      seenCredsd.add(name);
    }
  }
  if (!seenSources.has(target.sourceId)) {
    throw new Error("Invalid stock Strands Box model source");
  }
  return target.sources;
}

export function requireModelKey(key) {
  if (typeof key !== "string" || !/^[!-~]{16,4096}$/u.test(key) || key.startsWith("strands_box_")) {
    throw new Error("Invalid stock Strands Box model credential");
  }
  return key;
}

async function projection(control, path, signal) {
  const deadline = performance.now() + 180_000;
  while (!control.destroyed && !signal?.aborted && performance.now() < deadline) {
    try {
      const bytes = readFileSync(path);
      if (bytes.length > 65536) throw new Error();
      return JSON.parse(bytes.toString());
    } catch (error) {
      // In particular, do not propagate a parser message containing secret bytes.
      if (error.code !== "ENOENT") throw new Error("Invalid stock Strands Box projection");
      await delay(500, undefined, { signal });
    }
  }
  throw new Error("Stock Strands Box staging interrupted");
}

// Only the trusted launcher reads material. Retain all initial values through
// release. Static values stay fixed; rotating values seed stock-credsd.
export async function holdStockCredentials(
  control,
  target,
  podUid,
  config,
  policy,
  materialPath = "/run/strands-material/material.json",
  releasePath = "/run/strands-release/release",
  signal,
) {
  const sources = normalizeTargetSources(target);
  const { configurationId } = target;
  const interrupt = () => control.destroy();
  // Before release no bytes may travel from the listener to the workload.
  control.on("data", interrupt);
  control.on("error", interrupt);
  control.once("end", interrupt);
  try {
    const material = await projection(control, materialPath, signal);
    const sandboxId = material?.sandboxId;
    const rawDeliveries = material?.deliveries;
    const proofKey = material?.proofKey;
    if (
      !id(sandboxId) ||
      !id(podUid) ||
      !digest(proofKey) ||
      !Array.isArray(rawDeliveries) ||
      rawDeliveries.length !== sources.length
    ) {
      throw new Error("Invalid stock Strands Box delivery");
    }
    const owner = { sandboxId, configurationId, podUid };
    const validatedDeliveries = [];
    const versions = {};
    for (const [i, { sourceId, rotating }] of sources.entries()) {
      const delivery = rawDeliveries[i];
      const version = delivery?.version;
      const value = requireModelKey(delivery?.value);
      if (
        delivery?.sourceId !== sourceId ||
        !id(version) ||
        (rotating ? !validExpiry(delivery?.expiresAt) : delivery?.expiresAt !== undefined)
      ) {
        throw new Error("Invalid stock Strands Box delivery");
      }
      const entry = {
        sourceId,
        version,
        value,
        ...(rotating ? { expiresAt: delivery.expiresAt } : {}),
      };
      validatedDeliveries.push(entry);
      versions[sourceId] = version;
    }
    if (!isDeepStrictEqual(material, { ...owner, proofKey, deliveries: validatedDeliveries })) {
      throw new Error("Invalid stock Strands Box delivery");
    }
    const receipt = {
      versions,
      challenge: randomBytes(32).toString("hex"),
      configHash: createHash("sha256").update(config).digest("hex"),
      policyHash: createHash("sha256").update(policy).digest("hex"),
    };
    // Only the pinned diagnostic channel needs this proof. Keep it out of the
    // ConfigMap and never expose the one-time proof key outside the Secret.
    const materialProof = createHmac("sha256", Buffer.from(proofKey, "hex"))
      .update(receipt.challenge)
      .update(JSON.stringify(validatedDeliveries))
      .digest("hex");
    control.write(JSON.stringify({ ...receipt, materialProof }) + "\n");
    const release = await projection(control, releasePath, signal);
    const { account, ...approved } = release;
    if (control.destroyed || !isDeepStrictEqual(approved, { ...owner, ...receipt })) {
      throw new Error("Invalid stock Strands Box release");
    }
    control.pause();
    control.write('"released"\n');

    const credsd = sources.flatMap(({ sourceId, rotating, credsd }, index) => {
      const { version, value, expiresAt } = validatedDeliveries[index];
      return credsd.map((credential) => ({
        credential,
        sourceId,
        rotating,
        format: credential === "github_git" ? "github_basic" : "bearer",
        initial: { version, value, ...(rotating ? { expiresAt } : {}) },
      }));
    });
    return { credsd, account };
  } finally {
    control.off("data", interrupt);
    control.off("error", interrupt);
    control.off("end", interrupt);
  }
}

// Exactly two launcher records precede the contained process's frames. Once
// released, workload bytes cannot modify the receipt or assert another version.
export function stockStage(target) {
  const sources = normalizeTargetSources(target);
  const expectedSourceIds = sources.map((entry) => entry.sourceId);
  let staged;
  return {
    get held() {
      return !staged?.released;
    },
    consume(message) {
      if (staged?.released) return false;
      if (staged) {
        if (message !== "released") throw new Error("Invalid stock Strands Box release record");
        staged = { ...staged, released: true };
      } else {
        const { challenge, configHash, policyHash, versions, materialProof } = message ?? {};
        const validatedVersions = {};
        const validVersions =
          versions &&
          typeof versions === "object" &&
          !Array.isArray(versions) &&
          Object.keys(versions).length === expectedSourceIds.length &&
          expectedSourceIds.every((sourceId) => {
            const version = Object.hasOwn(versions, sourceId) ? versions[sourceId] : undefined;
            if (!id(version)) return false;
            validatedVersions[sourceId] = version;
            return true;
          });
        if (
          !validVersions ||
          !digest(challenge) ||
          !digest(materialProof) ||
          !digest(configHash) ||
          !digest(policyHash) ||
          !isDeepStrictEqual(message, {
            challenge,
            materialProof,
            configHash,
            policyHash,
            versions: validatedVersions,
          })
        ) {
          throw new Error("Invalid stock Strands Box staging record");
        }
        staged = { ...message, released: false };
      }
      return true;
    },
    async status(native) {
      const result = staged?.released ? await native() : { state: "starting" };
      return staged ? { ...result, staged } : result;
    },
  };
}
