import { WORKSPACE_FILE_NAMES } from "@openclaw-enterprise/contracts";
import type {
  AgentRevision,
  WorkspaceFileName,
  CreateAgentAutomationBody,
  UpdateAgentAutomationBody,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";

const ALLOWED_WORKSPACE_FILES = new Set<string>(WORKSPACE_FILE_NAMES);

export interface ControllerWorkspaceFileData {
  readonly name: WorkspaceFileName;
  readonly content: string;
  readonly size?: number;
}

export interface ControllerWorkspaceFileMetadata {
  readonly name: WorkspaceFileName;
  readonly size?: number;
}

export interface ControllerWorkspaceFileReadRequest {
  readonly revision: Readonly<AgentRevision>;
  readonly filename: WorkspaceFileName;
  readonly signal: AbortSignal;
  readonly deadline: Date;
}

export interface ControllerWorkspaceFileWriteRequest extends ControllerWorkspaceFileReadRequest {
  readonly content: string;
}

export type ControllerWorkspaceFileReadResult =
  | {
      readonly status: "ok";
      readonly file: ControllerWorkspaceFileData;
    }
  | {
      readonly status: "missing";
    }
  | {
      readonly status: "unavailable";
    };

export type ControllerWorkspaceFileWriteResult =
  | {
      readonly status: "ok";
      readonly file: ControllerWorkspaceFileMetadata;
    }
  | {
      readonly status: "missing";
    }
  | {
      readonly status: "unavailable";
    };

export interface ControllerWorkspaceFilesAccess {
  read(request: ControllerWorkspaceFileReadRequest): Promise<ControllerWorkspaceFileReadResult>;
  write(request: ControllerWorkspaceFileWriteRequest): Promise<ControllerWorkspaceFileWriteResult>;
}

export class ControllerWorkspaceFileUnknownOutcomeError extends Error {
  override readonly cause: unknown;

  constructor(
    message = "The workspace file write outcome is unknown.",
    options: { readonly cause?: unknown } = {},
  ) {
    super(message);
    this.name = "ControllerWorkspaceFileUnknownOutcomeError";
    this.cause = options.cause;
  }
}

export function isAllowedWorkspaceFileName(name: string): name is WorkspaceFileName {
  return ALLOWED_WORKSPACE_FILES.has(name);
}

type AutomationPage = { offset: number; limit: number };
type AutomationCreate = { kind: "create"; body: Static<typeof CreateAgentAutomationBody> };
type AutomationList = { kind: "list"; page: AutomationPage };
type AutomationGet = { kind: "get"; id: string };
type AutomationUpdate = {
  kind: "update";
  id: string;
  body: Static<typeof UpdateAgentAutomationBody>;
};
type AutomationDelete = { kind: "delete"; id: string; expectedConfigRevision: string };
type AutomationRuns = { kind: "runs"; id: string; page: AutomationPage };

export type AutomationCommand =
  | AutomationCreate
  | AutomationList
  | AutomationGet
  | AutomationUpdate
  | AutomationDelete
  | AutomationRuns;

export function isAutomationMutation(command: AutomationCommand): boolean {
  return command.kind === "create" || command.kind === "update" || command.kind === "delete";
}
