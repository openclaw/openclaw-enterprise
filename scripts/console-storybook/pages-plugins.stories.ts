import { story } from "./story.ts";

export default { title: "Pages/Plugins" };

export const Directory = story("pluginDirectory");
export const Usage = story("pluginDirectoryUsage");
export const UsageLoading = story("pluginDirectoryUsageLoading");
export const UsageUnavailable = story("pluginDirectoryUsageUnavailable");
export const Details = story("pluginDirectoryDetails");
export const DetailsUnavailable = story("pluginDirectoryDetailsUnavailable");
export const Mobile = story("pluginDirectoryMobile");
export const ImportPlugin = story("pluginDirectoryImport");
export const OAuthAfterPublish = story("pluginDirectoryOAuth");
export const OAuthUnavailable = story("pluginDirectoryOAuthUnavailable");
export const NamespacePublisher = story("pluginDirectoryNamespace");
export const PublishNamespacePlugin = story("pluginImport");
export const PluginPublicationDenied = story("pluginImportDenied");
export const UnsupportedPluginArchive = story("pluginImportInvalid");
export const ReadOnly = story("pluginDirectoryReader");
export const Empty = story("pluginDirectoryEmpty");
export const Loading = story("pluginDirectoryLoading");
export const LoadFailed = story("pluginDirectoryError");
