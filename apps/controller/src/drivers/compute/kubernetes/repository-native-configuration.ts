import type {
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
} from "@openclaw-enterprise/contracts";
import { configurationSettingMessage } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { RevisionGatewayConfigurationError } from "../configuration-failure.ts";

export const REPOSITORY_CLIENT_BIN = "/opt/oce/repository-credentials/bin";

export const IMAGE_SKILLS_DIRECTORY = "/usr/local/lib/oce/skills";
// A Strands Box Shell serves only the home and the workspace, so a Box Pod copies the skills here.
export const BOX_SKILLS_DIRECTORY = "/home/node/.oce/skills";
// The Gateway builds the skill list from its own disk, so its Pod needs the same copy.
export function copyImageSkills(destination: string): string {
  return `{const fs=require("node:fs"); fs.rmSync(${JSON.stringify(destination)},{recursive:true,force:true}); fs.cpSync(${JSON.stringify(IMAGE_SKILLS_DIRECTORY)},${JSON.stringify(destination)},{recursive:true});}`;
}
const REPOSITORY_REST_SKILL = "github-repository-rest";
const DIRECT_CREDENTIAL_SKILL = "direct-credentials";
const DIRECT_CREDENTIAL_SKILL_DIRECTORY = `${IMAGE_SKILLS_DIRECTORY}/${DIRECT_CREDENTIAL_SKILL}`;

function object(
  value: OpenClawConfigurationValue | undefined,
  path: string,
): OpenClawConfigurationDocument {
  if (value === undefined) {
    return {};
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RevisionGatewayConfigurationError(
      configurationSettingMessage(path, "must be an object"),
    );
  }
  return value as OpenClawConfigurationDocument;
}

function projectExec(
  value: OpenClawConfigurationValue | undefined,
  inheritedPaths: OpenClawConfigurationValue | undefined,
  path: string,
): OpenClawConfigurationDocument {
  const exec = object(value, path);
  const paths = exec.pathPrepend === undefined ? inheritedPaths : exec.pathPrepend;
  if (
    paths !== undefined &&
    (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string"))
  ) {
    throw new RevisionGatewayConfigurationError(
      configurationSettingMessage(`${path}.pathPrepend`, "must be an array of strings"),
    );
  }
  return {
    ...exec,
    pathPrepend: [
      REPOSITORY_CLIENT_BIN,
      ...(paths ?? []).filter((entry) => entry !== REPOSITORY_CLIENT_BIN),
    ],
  };
}

function projectAgent(
  value: OpenClawConfigurationValue,
  inheritedPaths: OpenClawConfigurationValue | undefined,
  path: string,
): OpenClawConfigurationDocument {
  const agent = object(value, path);
  const tools = object(agent.tools, `${path}.tools`);
  if (tools.exec === undefined) {
    return agent;
  }
  // Agent pathPrepend replaces the global list, so preserve its effective inheritance.
  return {
    ...agent,
    tools: {
      ...tools,
      exec: projectExec(tools.exec, inheritedPaths, `${path}.tools.exec`),
    },
  };
}

export function repositoryNativeConfiguration(
  configuration: OpenClawConfigurationDocument,
): OpenClawConfigurationDocument {
  const tools = object(configuration.tools, "tools");
  // Native gateway exec prepends the login-shell PATH before applying this setting.
  const exec = projectExec(tools.exec, undefined, "tools.exec");
  const agents = object(configuration.agents, "agents");
  // The roster is agents.entries. Any agents.list passes through untouched, and
  // validateHarnessAuth then refuses every list the Gateway rejects.
  const entries =
    agents.entries === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(object(agents.entries, "agents.entries")).map(([id, value]) => [
            id,
            projectAgent(value, exec.pathPrepend, "agents.entries entry"),
          ]),
        );
  return {
    ...configuration,
    tools: { ...tools, exec },
    ...(entries === undefined ? {} : { agents: { ...agents, entries } }),
  };
}

type SkillSelection = (skills: OpenClawConfigurationValue[]) => OpenClawConfigurationValue[];

function selectSkills(
  configuration: OpenClawConfigurationDocument,
  select: SkillSelection,
): OpenClawConfigurationDocument {
  const skills = configuration.skills;
  if (!Array.isArray(skills)) {
    return configuration;
  }
  return { ...configuration, skills: [...new Set(select(skills))] };
}

function includeSkill(
  configuration: OpenClawConfigurationDocument,
  directory: string,
  select: SkillSelection,
): OpenClawConfigurationDocument {
  const skills = object(configuration.skills, "skills");
  const load = object(skills.load, "skills.load");
  const extraDirs = load.extraDirs ?? [];
  if (!Array.isArray(extraDirs) || extraDirs.some((dir) => typeof dir !== "string")) {
    throw new RevisionGatewayConfigurationError(
      configurationSettingMessage("skills.load.extraDirs", "must be an array of strings"),
    );
  }
  const agents = object(configuration.agents, "agents");
  return {
    ...configuration,
    skills: {
      ...skills,
      load: { ...load, extraDirs: [...new Set([...extraDirs, directory])] },
    },
    agents: {
      ...agents,
      ...(agents.defaults === undefined
        ? {}
        : { defaults: selectSkills(object(agents.defaults, "agents.defaults"), select) }),
      ...(agents.entries === undefined
        ? {}
        : {
            entries: Object.fromEntries(
              Object.entries(object(agents.entries, "agents.entries")).map(([id, agent]) => [
                id,
                selectSkills(object(agent, "agents.entries entry"), select),
              ]),
            ),
          }),
    },
  };
}

export function usesBoxRepositoryRestSkill(configuration: OpenClawConfigurationDocument) {
  const skills = asRecord(configuration.skills);
  const directories = asRecord(skills?.load)?.extraDirs;
  const entry = asRecord(skills?.entries)?.[REPOSITORY_REST_SKILL];
  return (
    Array.isArray(directories) &&
    directories.includes(`${BOX_SKILLS_DIRECTORY}/${REPOSITORY_REST_SKILL}`) &&
    asRecord(entry)?.enabled !== false
  );
}

export function includeRepositoryRestSkill(
  configuration: OpenClawConfigurationDocument,
  skillsDirectory = IMAGE_SKILLS_DIRECTORY,
): OpenClawConfigurationDocument {
  return includeSkill(configuration, `${skillsDirectory}/${REPOSITORY_REST_SKILL}`, (skills) =>
    skills.map((name) =>
      typeof name === "string" && name.trim() === "github" ? REPOSITORY_REST_SKILL : name,
    ),
  );
}

/** Tell a Dedicated OpenClaw Agent how its tools read direct credentials; an explicit selection gains it. */
export function includeDirectCredentialSkill(
  configuration: OpenClawConfigurationDocument,
): OpenClawConfigurationDocument {
  return includeSkill(configuration, DIRECT_CREDENTIAL_SKILL_DIRECTORY, (skills) => [
    ...skills,
    DIRECT_CREDENTIAL_SKILL,
  ]);
}

/** Replace the generic GitHub instructions, which recommend commands outside the Repository policy. */
export function repositoryRestSkillConfiguration(
  configuration: OpenClawConfigurationDocument,
  publicationAllowed: boolean,
  skillsDirectory = IMAGE_SKILLS_DIRECTORY,
): OpenClawConfigurationDocument {
  const skills = object(configuration.skills, "skills");
  const entries = object(skills.entries, "skills.entries");
  const github = { ...object(entries.github, "skills.entries.github"), enabled: false };
  if (!publicationAllowed) {
    return {
      ...configuration,
      skills: {
        ...skills,
        entries: {
          ...entries,
          github,
          [REPOSITORY_REST_SKILL]: {
            ...object(entries[REPOSITORY_REST_SKILL], `skills.entries.${REPOSITORY_REST_SKILL}`),
            enabled: false,
          },
        },
      },
    };
  }
  return includeRepositoryRestSkill(
    {
      ...configuration,
      skills: {
        ...skills,
        entries: { ...entries, github },
      },
    },
    skillsDirectory,
  );
}

/** The Box Shell cannot read bundled skills. Preserve an explicit selection. */
export function withoutBundledSkills(
  configuration: OpenClawConfigurationDocument,
): OpenClawConfigurationDocument {
  const skills = object(configuration.skills, "skills");
  return skills.allowBundled === undefined
    ? { ...configuration, skills: { ...skills, allowBundled: [] } }
    : configuration;
}
