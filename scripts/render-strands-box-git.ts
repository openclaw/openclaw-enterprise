#!/usr/bin/env node
// Render nonsecret files only. The operator owns the delegation and must verify
// physical mounts, ownership and the private issuer socket before launch.
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ANY_EXECUTABLE, admitRepositoryNetworkPolicy } from "../packages/contracts/src/index.ts";
import {
  boxConfigFiles,
  gitRoute,
} from "../apps/controller/src/drivers/sandbox/strands-box/config.ts";

function refuse(): never {
  throw new Error("Invalid stock Box render input");
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const absolute = (p: unknown): p is string =>
  typeof p === "string" && /^\/[a-zA-Z0-9._/+-]+$/u.test(p) && posix.normalize(p) === p;
const inside = (path: string, root: string) => path === root || path.startsWith(root + "/");
const publicPath = (path: unknown): path is string =>
  absolute(path) &&
  !path.endsWith("/") &&
  ["/etc/strands-box", "/run/strands-box", "/var/run/strands-box", "/proc", "/sys", "/dev"].every(
    (root) => !inside(path, root) && !inside(root, path),
  );
const paths = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(publicPath);
function layout(input: unknown): Omit<Parameters<typeof boxConfigFiles>[0], "network"> {
  if (
    !record(input) ||
    !isDeepStrictEqual(Object.keys(input).sort(), [
      "command",
      "exec",
      "name",
      "read",
      "workspace",
      "write",
    ])
  ) {
    refuse();
  }
  const { name, command, workspace, read, write, exec } = input;
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9_-]{1,32}$/u.test(name) ||
    !publicPath(workspace) ||
    !Array.isArray(command) ||
    command.length !== 1 ||
    !publicPath(command[0]) ||
    !paths(read) ||
    !paths(write) ||
    !write.every((path) => inside(path, workspace)) ||
    !paths(exec)
  ) {
    refuse();
  }
  return {
    name,
    command,
    workspace,
    read,
    write,
    exec,
    state: "/run/strands-box/state",
    policyFile: "/etc/strands-box/policy.dw",
  };
}

try {
  const [policyPath, ceilingPath, layoutPath] = process.argv.slice(2);
  if (!policyPath || !ceilingPath || !layoutPath || process.argv.length !== 5) {
    refuse();
  }
  const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));
  const delegation = await json(ceilingPath);
  if (
    !record(delegation) ||
    !isDeepStrictEqual(Object.keys(delegation).sort(), [
      "binary",
      "repositoryNetworkPolicyCeiling",
    ]) ||
    delegation.binary !== ANY_EXECUTABLE
  ) {
    refuse();
  }
  const policy = await json(policyPath);
  if (
    !record(policy) ||
    typeof policy.driverId !== "string" ||
    !policy.driverId ||
    !record(policy.repositoryNetworkPolicy)
  ) {
    refuse();
  }
  const admitted = admitRepositoryNetworkPolicy(
    policy.repositoryNetworkPolicy.grants,
    delegation.repositoryNetworkPolicyCeiling,
  );
  // Compare the entire saved snapshot, including its canonical identity. An
  // executable-specific addition cannot become a grant for all Agent children.
  if (
    !admitted ||
    !isDeepStrictEqual(policy, {
      driverId: policy.driverId,
      implementation: "strands-box",
      version: 1,
      defaults: {},
      additions: [],
      repositoryNetworkPolicy: admitted,
    })
  ) {
    refuse();
  }
  const files = boxConfigFiles({
    ...layout(await json(layoutPath)),
    network: { routes: [gitRoute(admitted.grants)] },
  });
  process.stdout.write(JSON.stringify(files) + "\n");
} catch {
  console.error(
    "Cannot render stock Box Git files. Expected a canonical SandboxPolicySnapshot, whole-Agent delegation with installation ceiling, and standalone launch layout.",
  );
  process.exitCode = 1;
}
