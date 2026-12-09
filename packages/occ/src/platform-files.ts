import { createHash, randomUUID } from "node:crypto";
import type { AuditEvent, PlatformFile, SecretDriver } from "@openclaw-enterprise/contracts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import type { DriverRegistry } from "./driver-registry.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { CREDENTIAL_WITHDRAWAL_TARGET } from "./controller-work.ts";
import {
  DependencyUnavailableError,
  ResourceStateConflictError,
  ConfigurationHarnessError,
} from "./errors.ts";

export interface FileImport {
  readonly driverId: string;
  readonly file: PlatformFile;
  readonly status: "pending" | "current" | "retired";
  readonly reservedAt: number;
}

export interface PlatformAgentState {
  readonly imports: readonly FileImport[];
  readonly withdrawn: readonly string[];
  readonly cleaned: readonly string[];
}

function invalid(): never {
  throw new ConfigurationHarnessError("Invalid private Platform file or subject.");
}
function conflict(): never {
  throw new ResourceStateConflictError("Platform assignment changed or is unavailable.");
}

// MIT v2 records have signed lengths (negative entries are deleted slots).
// Validate every live key's complete identity before accepting any bytes.
function validateKeytab(bytes: Buffer, subject: string) {
  if (bytes.readUInt16BE(0) !== 0x0502) {
    invalid();
  }
  let count = 0;
  for (let offset = 2; offset < bytes.length;) {
    const length = bytes.readInt32BE(offset);
    offset += 4;
    if (length === 0 && offset === bytes.length) {
      break;
    }
    if (!length || Math.abs(length) > bytes.length - offset) {
      invalid();
    }
    const entry = bytes.subarray(offset, offset + Math.abs(length));
    offset += Math.abs(length);
    if (length < 0) {
      // MIT permits zero-filled holes. Never project stale keys from deleted slots.
      if (entry.some((byte) => byte !== 0)) {
        invalid();
      }
      continue;
    }
    const components = entry.readUInt16BE(0);
    let pos = 2;
    const part = () => {
      const n = entry.readUInt16BE(pos);
      pos += 2;
      const value = new TextDecoder("utf-8", { fatal: true }).decode(entry.subarray(pos, pos + n));
      pos += n;
      if (!value || /[/@\\]/.test(value)) {
        invalid();
      }
      return value;
    };
    const realm = part();
    if (
      !components ||
      Array.from({ length: components }, part).join("/") + "@" + realm !== subject
    ) {
      invalid();
    }
    pos += 9;
    const enctype = entry.readUInt16BE(pos);
    const size = entry.readUInt16BE(pos + 2);
    // MIT 1.14 added kvno32. Heimdal can append flags after kvno32.
    if (!enctype || !size || ![0, 4, 8].includes(length - pos - 4 - size)) {
      invalid();
    }
    count++;
  }
  if (!count) {
    invalid();
  }
}

function fileDigest(value: string) {
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.length > 262144 || bytes.toString("base64") !== value) {
    invalid();
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function address(namespaceId: string, agentId: string, driverId: string, version: string) {
  return ["platform", namespaceId, agentId, driverId, version].join(":");
}

export async function platformStoreIdentity(
  store: SecretDriver,
  installationId: string,
  create = false,
) {
  const ref = { installationId, id: "platform-store:" + store.id };
  const read = () => store.withValue(ref, async (value) => value);
  let id: string;
  try {
    id = await read();
  } catch {
    if (!create) {
      throw new DependencyUnavailableError("Platform storage unavailable.");
    }
    await store.create(ref, randomUUID()).catch(() => undefined);
    id = await read();
  }
  if (!/^[a-f0-9-]{36}$/.test(id)) {
    conflict();
  }
  return JSON.stringify([store.implementation, store.id, id]);
}

export async function verifyPlatformStore(
  store: SecretDriver,
  installationId: string,
  namespaceId: string,
  agentId: string,
  driverId: string,
  file: PlatformFile,
) {
  if (
    file.ref.installationId !== installationId ||
    file.ref.id !== address(namespaceId, agentId, driverId, file.version) ||
    file.store !== (await platformStoreIdentity(store, installationId))
  ) {
    conflict();
  }
}

export async function readPlatformFile(
  store: SecretDriver,
  installationId: string,
  namespaceId: string,
  agentId: string,
  driverId: string,
  file: PlatformFile,
) {
  await verifyPlatformStore(store, installationId, namespaceId, agentId, driverId, file);
  return store.withValue(file.ref, async (value) => {
    if (fileDigest(value) !== file.digest) {
      conflict();
    }
    return value;
  });
}

export function createPlatformFiles(
  installationId: string,
  transactions: ControllerTransactions,
  authority: ControllerAuthority,
  drivers: DriverRegistry,
) {
  return async function credential(
    actorId: string,
    namespaceId: string,
    agentId: string,
    driverId: string,
    input:
      | { method: "GET" }
      | { method: "DELETE"; expectedVersion: string }
      | { method: "PUT"; subject: string; file: string; expectedVersion?: string },
    event: () => AuditEvent,
  ) {
    const authorize = async () => {
      await authority.authorize(actorId, "administer", {
        kind: "installation",
        id: installationId,
      });
      await authority.authorize(actorId, "read", {
        kind: "namespace",
        id: namespaceId,
        namespaceId,
      });
      await authority.authorize(actorId, "read", { kind: "agent", id: agentId, namespaceId });
    };
    const lock = async (state: PlatformUnitOfWork) => {
      await authority.holdAuthority(state);
      await authorize();
      await state.namespaces.lockNamespace(namespaceId);
      const agent = await state.agents.lockAgent(namespaceId, agentId);
      if (agent?.status !== "active") {
        conflict();
      }
      return state.agents.platformState(namespaceId, agentId);
    };
    const store = () => drivers.selectedDriver("secret");
    const publish = async (
      state: PlatformUnitOfWork,
      saved: PlatformAgentState,
      next?: PlatformFile,
    ) => {
      const current = saved.imports.find((i) => i.driverId === driverId && i.status === "current");
      const withdrawn = [...saved.withdrawn];
      if (current) {
        for (const revision of await state.revisions.listRevisions(namespaceId, agentId)) {
          if (
            !withdrawn.includes(revision.id) &&
            revision.platform?.some(
              (d) => d.id === driverId && d.file?.version === current.file.version,
            )
          ) {
            withdrawn.push(revision.id);
            await state.operations.append({
              kind: "agent_revision",
              namespaceId,
              resourceId: revision.id,
              action: "reconcile",
              actorId,
              target: CREDENTIAL_WITHDRAWAL_TARGET,
              operationId: "platform-" + randomUUID(),
            });
          }
        }
      }
      const imports = saved.imports.map((i) =>
        i === current
          ? { ...i, status: "retired" as const }
          : i.file.version === next?.version
            ? { ...i, status: "current" as const }
            : i,
      );
      await state.agents.savePlatformState(namespaceId, agentId, { ...saved, imports, withdrawn });
      await state.audit.append(event());
    };
    let identity: string | undefined;
    if (input.method === "PUT") {
      await authorize();
      identity = await platformStoreIdentity(store(), installationId, true);
    }
    const reserved = await transactions.transact(async (state) => {
      const saved = await lock(state);
      const registration = drivers.platformDrivers([driverId])[0]!;
      const credential = registration.manifest.credential;
      const current = saved.imports.find((i) => i.driverId === driverId && i.status === "current");
      if (input.method === "GET") {
        if (!credential && !current) {
          conflict();
        }
        return current?.file;
      }
      if (saved.imports.some((i) => i.driverId === driverId && i.status === "pending")) {
        throw new ResourceStateConflictError(
          "A private import is pending. Retry after the reservation resolves.",
        );
      }
      if (current?.file.version !== input.expectedVersion) {
        conflict();
      }
      if (input.method === "DELETE") {
        if (!current) {
          conflict();
        }
        await publish(state, saved);
        return undefined;
      }
      if (!credential || !/^[!-~]{1,256}$/.test(input.subject) || input.subject.includes("$(")) {
        invalid();
      }
      const digest = fileDigest(input.file);
      if (credential.format === "kerberos-keytab") {
        try {
          validateKeytab(Buffer.from(input.file, "base64"), input.subject);
        } catch {
          invalid();
        }
      } else if (credential.format !== "opaque") {
        invalid();
      }
      const version = randomUUID();
      const file = {
        format: credential.format,
        subject: input.subject,
        version,
        digest,
        store: identity!,
        ref: { installationId, id: address(namespaceId, agentId, driverId, version) },
      };
      await state.agents.savePlatformState(namespaceId, agentId, {
        ...saved,
        imports: [...saved.imports, { file, driverId, status: "pending", reservedAt: Date.now() }],
      });
      return file;
    });
    if (input.method === "PUT" && reserved) {
      await transactions.transact(
        async (state) => {
          // Serialize only this unique reservation with collection. Do not
          // hold IAM, Namespace or Agent row locks over Secret Driver I/O.
          if (!(await state.agents.tryHoldPlatformEffect(reserved.version))) {
            conflict();
          }
          const pending = await state.agents.platformState(namespaceId, agentId);
          if (
            !pending.imports.some(
              (i) => i.status === "pending" && i.file.version === reserved.version,
            )
          ) {
            conflict();
          }
          try {
            await store()
              .create(reserved.ref, input.file)
              .catch(() => undefined);
            await readPlatformFile(
              store(),
              installationId,
              namespaceId,
              agentId,
              driverId,
              reserved,
            );
          } catch {
            throw new DependencyUnavailableError("Private Platform import could not be confirmed.");
          }
          const saved = await lock(state);
          if (
            !saved.imports.some(
              (i) => i.file.version === reserved.version && i.status === "pending",
            ) ||
            saved.imports.find((i) => i.driverId === driverId && i.status === "current")?.file
              .version !== input.expectedVersion
          ) {
            conflict();
          }
          await publish(state, saved, reserved);
        },
        { readCommitted: true },
      );
    }
    return reserved ? { version: reserved.version } : null;
  };
}
