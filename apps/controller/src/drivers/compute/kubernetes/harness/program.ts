import type {
  HarnessRetainedDirectory,
  SandboxEnvironmentVariable,
  WorkspaceSetup,
} from "@openclaw-enterprise/contracts";
import { match } from "ts-pattern";
import { nodeProgramArguments } from "../../node-program.ts";
import type { OpenClawProgram } from "../../openclaw-program.ts";
import { workspaceSetupVerifier } from "../../workspace-setup-runtime.ts";
import {
  codexLaunchEntrypoint,
  type CodexSettings,
  nativeWorkerEntrypoint,
  piLaunchEntrypoint,
  RUNTIME_WRAPPER_COMMAND,
} from "../runtime-entrypoints.ts";
import type { HarnessRuntime } from "./runtime.ts";

interface NativeWorker {
  readonly kind: "native-worker";
  readonly configuration: string;
}

interface CodexAppServer extends CodexSettings {
  readonly kind: "codex-app-server";
}

/** Dedicated Pi: the Installation provider OCC resolved, rendered into Pi's own models.json. */
interface PiAcp {
  readonly kind: "pi-acp";
  readonly baseUrl: string;
  readonly api: string;
  /** The primary model first, then the other selected models. */
  readonly modelIds: readonly string[];
}

export type HarnessProgram = NativeWorker | CodexAppServer | PiAcp;
export type HarnessOwner = HarnessRuntime<unknown>["kind"];

export interface HarnessNode {
  readonly directory: HarnessRetainedDirectory;
  readonly environment: readonly SandboxEnvironmentVariable[];
  readonly setupFile: boolean;
}

// Only a Deployment-backed Codex or Pi Harness can read its setup code from a file.
export function workspaceNodeSetupFile(
  program: OpenClawProgram | undefined,
  owner: HarnessOwner,
): boolean {
  return (program === "codex-app-server" || program === "pi-acp") && owner === "kubernetes";
}

export function harnessCommand(
  input: {
    readonly program: HarnessProgram;
    readonly owner: HarnessOwner;
    readonly node?: HarnessNode | undefined;
    readonly workspaceSetup?: WorkspaceSetup | undefined;
  },
  inlineMcp: boolean,
): string[] {
  const { program, owner, node, workspaceSetup } = input;
  const providerOwned = owner === "sandbox";
  const verify =
    workspaceSetup === undefined
      ? ""
      : workspaceSetupVerifier(
          workspaceSetup,
          providerOwned ? { environment: "OPENCLAW_WORKSPACE_DIR" } : "/home/node/workspace",
        );
  const entrypoint = match(program)
    .with({ kind: "native-worker" }, () => nativeWorkerEntrypoint(inlineMcp))
    .with({ kind: "codex-app-server" }, (codex) =>
      codexLaunchEntrypoint({
        ...codex,
        providerOwned,
        withNode: node !== undefined,
        workspaceSetup: node !== undefined && workspaceSetup !== undefined,
      }),
    )
    .with({ kind: "pi-acp" }, () => piLaunchEntrypoint(node !== undefined))
    .exhaustive();
  return [...RUNTIME_WRAPPER_COMMAND, ...nodeProgramArguments(verify + entrypoint)];
}
