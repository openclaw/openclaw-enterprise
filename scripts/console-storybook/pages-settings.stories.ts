import { story } from "./story.ts";

export default { title: "Pages/Settings" };

export const Settings = { ...story("settings"), name: "Account" };
export const Appearance = story("settingsAppearance", { openInNewTab: true });
export const AppearancePhone = story("settingsAppearance", {
  name: "Appearance on a phone",
  frameWidth: "390px",
});
export const AppearanceStorageUnavailable = story("settingsAppearanceStorageUnavailable");
export const StrandsBoxCredentialProxy = {
  ...story("settingsStrandsProxy"),
  name: "Strands Box Credential Proxy",
};
export const SettingsNameIsEmail = {
  ...story("settingsNameIsEmail"),
  name: "Account without a display name",
};
export const SignOutFailure = { ...story("settingsSignOutFailure"), name: "Sign-out unconfirmed" };
export const ScimEnabled = { ...story("scimEnabled"), name: "SCIM enabled" };
export const ScimGroupsEnabled = { ...story("scimGroupsEnabled"), name: "SCIM groups enabled" };
export const ScimDisabled = { ...story("scimDisabled"), name: "SCIM disabled" };
export const ScimMissingSource = {
  ...story("scimMissingSource"),
  name: "SCIM requires a source",
};
export const ScimMissingOidc = { ...story("scimMissingOidc"), name: "SCIM requires OIDC" };
export const ScimMissingRecovery = {
  ...story("scimMissingRecovery"),
  name: "SCIM requires recovery",
};
export const ScimProviderMismatch = {
  ...story("scimProviderMismatch"),
  name: "SCIM provider changed",
};
export const ScimTokenDisplay = { ...story("scimTokenDisplay"), name: "SCIM token display" };
export const ScimTokenUnconfirmed = {
  ...story("scimTokenUnconfirmed"),
  name: "SCIM token response lost",
};
export const ScimPermissionDenied = {
  ...story("scimPermissionDenied"),
  name: "SCIM permission denied",
};
export const ScimConfigurationConflict = {
  ...story("scimConfigurationConflict"),
  name: "SCIM configuration changed",
};
export const ScimConfigurationLoading = {
  ...story("scimConfigurationLoading"),
  name: "SCIM configuration loading",
};
export const ScimConfigurationFailure = {
  ...story("scimConfigurationFailure"),
  name: "SCIM configuration unavailable",
};

export const DriverValuesUnavailable = {
  ...story("settingsDriverValuesUnavailable"),
  name: "Driver values unavailable",
};
export const NoDriverConfigurations = {
  ...story("settingsDriverConfigurationsEmpty"),
  name: "No Driver configurations",
};
export const DriverConfigurationLoading = {
  ...story("settingsDriverConfigurationsLoading"),
  name: "Driver configuration loading",
};
export const DriverConfigurationFailure = {
  ...story("settingsDriverConfigurationsFailure"),
  name: "Driver configuration unavailable",
};
export const DriverConfigurationDenied = {
  ...story("settingsDriverConfigurationsDenied"),
  name: "No Installation admin access: no Driver query",
};
export const DriverConfigurationEndpointRefused = {
  ...story("settingsDriverConfigurationsEndpointRefused"),
  name: "Driver configuration endpoint refused",
};

export const NestedDriverValues = {
  ...story("settingsDriverNestedValues"),
  name: "Nested Driver values",
};

export const SharedModelProvider = {
  ...story("settingsModelProvider"),
  name: "Shared model provider",
};

export const DebugEnabled = { ...story("settingsDebugEnabled"), name: "Debug mode enabled" };
export const StorageUnavailable = {
  ...story("settingsStorageUnavailable"),
  name: "Browser storage unavailable",
};

export const CeilingEmpty = { ...story("ceilingEmpty") };

export const CeilingLoading = { ...story("ceilingLoading") };

export const CeilingForbidden = { ...story("ceilingForbidden") };

export const CeilingUnavailable = { ...story("ceilingUnavailable") };

export const CeilingReview = { ...story("ceilingReview") };

export const CeilingSaved = { ...story("ceilingSaved") };

export const CeilingInvalid = { ...story("ceilingInvalid") };

export const CeilingConflict = { ...story("ceilingConflict") };

export const CeilingUncertain = { ...story("ceilingUncertain") };

export const CeilingPermissionLost = { ...story("ceilingPermissionLost") };

export const ServiceKeys = story("serviceKeys");
export const ServiceKeysSearch = story("serviceKeysSearch");
export const ServiceKeysPaginated = story("serviceKeysPaginated");
export const ServiceKeysManual = story("serviceKeysManual");
export const ServiceKeysEmpty = story("serviceKeysEmpty");
export const ServiceKeysLoading = story("serviceKeysLoading");
export const ServiceKeysUnavailable = story("serviceKeysUnavailable");
export const ServiceKeysGrantDenied = story("serviceKeysGrantDenied");
