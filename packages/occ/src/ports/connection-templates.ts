import type {
  InferenceConnectionTemplate,
  InferenceClientGrant,
  ConnectionTemplate,
  ConnectionTemplateVersion,
  OAuthConnectionTemplateVersion,
} from "@openclaw-enterprise/contracts";

export interface ConnectionTemplateReadRepository {
  findInferenceConnectionTemplate(id: string): Promise<InferenceConnectionTemplate | undefined>;
  listInferenceConnectionTemplates(): Promise<readonly InferenceConnectionTemplate[]>;
  findConnectionTemplate(templateId: string): Promise<Readonly<ConnectionTemplate> | undefined>;
  countNamespaceConnectionTemplates(namespaceId: string): Promise<number>;
  listConnectionTemplates(): Promise<readonly Readonly<ConnectionTemplate>[]>;
  findOAuthConnectionTemplateVersion(
    templateId: string,
    version: number,
  ): Promise<Readonly<OAuthConnectionTemplateVersion> | undefined>;
}

export interface ConnectionTemplateRepository extends ConnectionTemplateReadRepository {
  lockInferenceConnectionTemplate(id: string): Promise<InferenceConnectionTemplate | undefined>;
  createInferenceConnectionTemplate(
    template: InferenceConnectionTemplate,
    grant: InferenceClientGrant,
  ): Promise<void>;
  lockConnectionTemplate(templateId: string): Promise<Readonly<ConnectionTemplate> | undefined>;
  /** Inserts the template and its first version together. */
  createConnectionTemplate(template: ConnectionTemplate): Promise<Readonly<ConnectionTemplate>>;
  /** Renames, or appends `version` as the next version and makes it current. */
  updateConnectionTemplate(
    templateId: string,
    changes: { readonly displayName?: string; readonly version?: ConnectionTemplateVersion },
  ): Promise<Readonly<ConnectionTemplate> | undefined>;
  deleteConnectionTemplate(templateId: string): Promise<boolean>;
}
