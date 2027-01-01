import type {
  PlatformBinding,
  ChannelDriver,
  ChannelProviderDriver,
  ComputeDriver,
  Driver,
  DriverByCapability,
  DriverCapability,
  NamespaceLifecycleParticipant,
  PluginDriver,
  PluginDesiredState,
  RevisionHarnessDescriptor,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import { assertConfigurationSchema } from "@openclaw-enterprise/contracts";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import type { DriverConfigurationRegistry } from "./configuration-registry.ts";
import {
  capability,
  driverCapabilityContractError,
  driverHasValidLifecycleHooks,
} from "./driver-contract.ts";
import {
  ConfigurationHarnessError,
  DependencyUnavailableError,
  DriverSelectionError,
  NotImplementedError,
} from "./errors.ts";
import { InstalledDriver } from "./installed-driver.ts";
import {
  selectedNamespaceLifecycle,
  type NamespaceLifecycleBinding,
} from "./namespace-lifecycle.ts";

const invalidCapability = "The Driver does not satisfy its exact capability contract.";

export type CatalogOperation = "discoverCatalog" | "getCatalogPlugin";

/** The picker needs both operations. Each HTTP route needs only its own method. */
export function supportsCatalogDiscovery(driver: PluginDriver, operation?: CatalogOperation) {
  if (driver.discoveryCredential !== "none" && typeof driver.discoveryAccount !== "function") {
    return false;
  }
  return operation
    ? typeof driver[operation] === "function"
    : typeof driver.discoverCatalog === "function" && typeof driver.getCatalogPlugin === "function";
}

/** A catalog can recognize its selections without a network request. */
export function catalogOwner(
  drivers: readonly PluginDriver[],
  harness: Pick<RevisionHarnessDescriptor, "id" | "mode">,
  id: string,
) {
  return drivers.find((driver) => driver.catalogForHarness?.(harness)?.accepts(id));
}

/** One local catalog owns both packaged components and readable Namespace releases. */
export function combinedPluginDriver(drivers: readonly PluginDriver[], harnessId: string) {
  return drivers.find(
    (driver) =>
      driver.inspectPackage &&
      driver.catalogKind === "combined" &&
      (driver.catalogForHarness
        ? driver.catalogForHarness({ id: harnessId, mode: "dedicated" })
        : driver.harnessId === harnessId),
  );
}

export interface RegisteredDriver {
  readonly harnessId?: string;
  /** The channel provider that trusted composition bound to this Channel Driver. */
  readonly provider?: string;
  readonly owner?: InstalledDriver;
  readonly driver: Driver;
  readonly capability: DriverCapability;
  readonly id: string;
  readonly implementation: string;
}

export type DriverFor<Capability extends DriverCapability> = DriverByCapability[Capability];

interface DriverRegistryDependencies {
  readonly configurations: Pick<DriverConfigurationRegistry, "resolve">;
  readonly namespaceLifecycleBindings: readonly NamespaceLifecycleBinding[];
  readonly hasBuiltInRepositoryPolicy: () => boolean;
}

/** A Channel Driver's lookup schema must be a supported, closed object schema. */
function closedLookupSchema(driver: ChannelDriver): boolean {
  if (typeof driver.directoryContextSchema !== "function") {
    return false;
  }
  try {
    const schema = driver.directoryContextSchema();
    // The same check as Driver configuration schemas: valid JSON Schema, known formats, and a
    // schema that compiles, so a malformed one fails at install instead of per request.
    assertConfigurationSchema(schema);
    const root = asRecord(schema);
    return root?.type === "object" && root.additionalProperties === false;
  } catch {
    return false;
  }
}

function driverKey(capability: DriverCapability, id: string): string {
  return `${capability}\u0000${id}`;
}

function registeredDriverError(selected: RegisteredDriver, fallback: string): string | undefined {
  const sameIdentity =
    (!selected.owner || selected.owner.require(selected.capability) === selected.driver) &&
    selected.driver.id === selected.id &&
    selected.driver.capability === selected.capability &&
    selected.driver.implementation === selected.implementation &&
    (selected.capability !== "plugin" ||
      (selected.driver as PluginDriver).harnessId === selected.harnessId);
  return sameIdentity ? driverCapabilityContractError(selected.driver, fallback) : fallback;
}

export function unchangedDriver(selected: RegisteredDriver): boolean {
  return registeredDriverError(selected, invalidCapability) === undefined;
}

function requireRegisteredDriver(
  selected: RegisteredDriver | undefined,
  fallback: string,
): RegisteredDriver {
  if (!selected) {
    throw new DriverSelectionError(fallback);
  }
  const error = registeredDriverError(selected, fallback);
  if (error !== undefined) {
    throw new DriverSelectionError(error);
  }
  return selected;
}

/** Owns the live registrations and publishes selections after lifecycle validation. */
export class DriverRegistry {
  private readonly registrations = new Map<string, RegisteredDriver>();
  private readonly selections = new Map<DriverCapability, RegisteredDriver>();
  private platform: readonly PlatformBinding[] = [];
  installPlatformDrivers(drivers: readonly PlatformBinding[]) {
    if (this.platform.length || new Set(drivers.map((d) => d.id)).size !== drivers.length) {
      throw new DriverSelectionError("Duplicate Platform registration.");
    }
    const entries = drivers.map((driver) => this.driverRegistrationEntry(driver));
    for (const [key, entry] of entries) {
      this.registrations.set(key, entry);
    }
    this.platform = Object.freeze([...drivers]);
  }

  platformDrivers(ids?: readonly string[]): readonly PlatformBinding[] {
    if (ids !== undefined && (!Array.isArray(ids) || new Set(ids).size !== ids.length)) {
      throw new ConfigurationHarnessError("Invalid Platform Driver selection.");
    }
    const selected = this.platform.filter((d) => ids === undefined || ids.includes(d.id));
    if (ids && selected.length !== ids.length) {
      const missing = ids.filter(
        (id) =>
          !selected.some((d) => d.id === id) &&
          typeof id === "string" &&
          /^[a-z0-9-]{1,63}$/.test(id),
      );
      throw new ConfigurationHarnessError(
        "Unavailable Platform Driver selection" +
          (missing.length ? " (" + missing.join(", ") + ")" : "") +
          ".",
      );
    }
    for (const driver of selected) {
      const entry = this.registrations.get(driverKey("platform", driver.id));
      if (!entry || !unchangedDriver(entry)) {
        throw new DriverSelectionError("Platform Driver identity changed.");
      }
    }
    return selected;
  }
  private pluginRegistrations: readonly RegisteredDriver[] = [];
  private channelRegistrations: readonly RegisteredDriver[] = [];
  // Whether composition gave this controller its Channel Driver set, even an empty one.
  private channelSetInstalled = false;
  private readonly dependencies: DriverRegistryDependencies;

  constructor(dependencies: DriverRegistryDependencies) {
    this.dependencies = dependencies;
  }

  /** Read the exact selection record, for callers that recheck identity after external work. */
  selection(capability: DriverCapability): RegisteredDriver | undefined {
    return this.selections.get(capability);
  }

  hasSelection(capability: DriverCapability): boolean {
    return this.selections.has(capability);
  }

  hasPluginDrivers(): boolean {
    return this.pluginRegistrations.length > 0;
  }

  registerDriver<T extends Driver | InstalledDriver>(driver: T): T {
    const owner = driver instanceof InstalledDriver ? driver : undefined;
    const views = owner ? owner.capabilities.map((key) => owner.require(key)) : [driver as Driver];
    const entries = views.map((view) => this.driverRegistrationEntry(view, owner));
    if (
      owner &&
      [...this.registrations.values()].some((entry) => entry.owner?.ref.id === owner.ref.id)
    ) {
      throw new DriverSelectionError(
        "A Driver is already registered for this installation identity.",
      );
    }
    // Check every capability and conflict before exposing any part of this registration.
    for (const [key, entry] of entries) {
      this.registrations.set(key, entry);
    }
    return driver;
  }

  /** Install one trusted catalog per Harness family. */
  installPluginDrivers(drivers: readonly PluginDriver[]): void {
    const registrations = drivers.map((driver) => this.driverRegistrationEntry(driver));
    if (
      new Set(drivers.map((driver) => driver.harnessId)).size !== drivers.length ||
      new Set(drivers.map((driver) => driver.id)).size !== drivers.length
    ) {
      throw new DriverSelectionError(
        "Each Plugin Driver must have a distinct identity and Harness.",
      );
    }
    this.selectPluginRegistrations(registrations.map(([, entry]) => entry));
    for (const [key, entry] of registrations) {
      this.registrations.set(key, entry);
    }
  }

  private selectPluginRegistrations(entries: readonly RegisteredDriver[]): void {
    this.applyLifecycleDrivers(this.selections, [...entries, ...this.channelRegistrations]);
    this.pluginRegistrations = entries;
  }

  /** Install the provider-to-Driver set that trusted composition also gives Compute. */
  installChannelDrivers(providers: readonly ChannelProviderDriver[]): void {
    if (
      providers.some(
        ({ provider, driver }) =>
          !isNonEmptyString(provider) ||
          !/^[a-z][a-z0-9_-]{0,63}$/.test(provider) ||
          driver?.capability !== "channel" ||
          !closedLookupSchema(driver),
      ) ||
      new Set(providers.map(({ provider }) => provider)).size !== providers.length ||
      new Set(providers.map(({ driver }) => driver.id)).size !== providers.length
    ) {
      throw new DriverSelectionError(
        "Each channel provider must bind one distinct Channel Driver identity.",
      );
    }
    // The new set replaces the previous one, which may share Drivers with it. Release the
    // previous registrations first and restore them if the new set is refused.
    const previous = this.channelRegistrations
      .map((entry) => [driverKey("channel", entry.id), entry] as const)
      .filter(([key, entry]) => this.registrations.get(key) === entry);
    for (const [key] of previous) {
      this.registrations.delete(key);
    }
    let registrations: (readonly [string, RegisteredDriver])[];
    try {
      registrations = providers.map(({ provider, driver }) => {
        const [key, entry] = this.driverRegistrationEntry(driver);
        return [key, Object.freeze({ ...entry, provider })] as const;
      });
      this.applyLifecycleDrivers(this.selections, [
        ...this.pluginRegistrations,
        ...registrations.map(([, entry]) => entry),
      ]);
    } catch (error) {
      for (const [key, entry] of previous) {
        this.registrations.set(key, entry);
      }
      throw error;
    }
    for (const [key, entry] of registrations) {
      this.registrations.set(key, entry);
    }
    this.channelRegistrations = registrations.map(([, entry]) => entry);
    this.channelSetInstalled = true;
  }

  /**
   * Whether composition gave this controller the Installation's Channel Driver set, even an
   * empty one. The API owns that set; a controller without one, such as the provisioning
   * worker's, carries out work the API already checked.
   */
  ownsChannelDriverSet(): boolean {
    return this.channelSetInstalled;
  }

  /** Whether composition installed any Channel Driver; reads no Driver member. */
  hasChannelDrivers(): boolean {
    return this.channelRegistrations.length > 0;
  }

  /** Every installed Channel Driver, in composition order. */
  installedChannelDrivers(): readonly ChannelDriver[] {
    return this.channelRegistrations.map((entry) => {
      if (!unchangedDriver(entry)) {
        throw new DriverSelectionError("An installed Channel Driver changed identity.");
      }
      return entry.driver as ChannelDriver;
    });
  }

  /** The providers that have an installed Channel Driver, in composition order. */
  installedChannelProviders(): readonly string[] {
    return this.channelRegistrations.flatMap((entry) =>
      entry.provider === undefined ? [] : [entry.provider],
    );
  }

  /** The Channel Driver installed for one provider, or undefined. */
  channelDriver(provider: string): ChannelDriver | undefined {
    const entry = this.channelRegistrations.find((candidate) => candidate.provider === provider);
    return entry === undefined || !unchangedDriver(entry)
      ? undefined
      : (entry.driver as ChannelDriver);
  }

  private driverRegistrationEntry(
    driver: Driver,
    owner?: InstalledDriver,
  ): [string, RegisteredDriver] {
    if (
      !driver ||
      !isNonEmptyString(driver.id) ||
      !isNonEmptyString(driver.implementation) ||
      !capability(driver.capability) ||
      !driverHasValidLifecycleHooks(driver)
    ) {
      throw new DriverSelectionError(invalidCapability);
    }
    const error = driverCapabilityContractError(driver, invalidCapability);
    if (error !== undefined) {
      throw new DriverSelectionError(error);
    }
    if (driver.capability === "repo" && this.dependencies.hasBuiltInRepositoryPolicy()) {
      throw new DriverSelectionError(
        "Built-in repository policy cannot be combined with a registered Repo Driver.",
      );
    }
    const key = driverKey(driver.capability, driver.id);
    if (this.registrations.has(key)) {
      throw new DriverSelectionError(
        "A Driver is already registered for this exact capability and identity.",
      );
    }
    if (driver.capability === "sandbox" && (driver as SandboxDriver).networkPolicy !== undefined) {
      this.dependencies.configurations.resolve(
        "sandbox",
        driver.id,
        "agent",
        "sandbox-network-policy",
      );
    }
    return [
      key,
      Object.freeze({
        driver,
        ...(driver.capability === "plugin"
          ? { harnessId: (driver as PluginDriver).harnessId }
          : {}),
        capability: driver.capability,
        id: driver.id,
        implementation: driver.implementation,
        ...(owner && { owner }),
      }),
    ];
  }

  selectDriver<Capability extends DriverCapability>(
    selectedCapability: Capability,
    driverId: string,
  ): DriverFor<Capability> {
    if (!capability(selectedCapability) || !isNonEmptyString(driverId)) {
      throw new DriverSelectionError(
        "The Driver capability or implementation identity is invalid.",
      );
    }
    if (selectedCapability === "channel") {
      throw new DriverSelectionError("Install Channel Drivers per provider.");
    }
    const selected = requireRegisteredDriver(
      this.registrations.get(driverKey(selectedCapability, driverId)),
      "No registered Driver matches the exact selected capability and identity.",
    );
    if (selectedCapability === "plugin") {
      this.selectPluginRegistrations([selected]);
      return selected.driver as DriverFor<Capability>;
    }
    return this.applyDriverSelection(selectedCapability, selected);
  }

  selectedDriver<Capability extends DriverCapability>(
    selectedCapability: Capability,
  ): DriverFor<Capability> {
    if (!capability(selectedCapability) || selectedCapability === "channel") {
      throw new DriverSelectionError("The requested Driver capability is invalid.");
    }
    const selected =
      selectedCapability === "plugin" && this.pluginRegistrations.length === 1
        ? this.pluginRegistrations[0]
        : this.selections.get(selectedCapability);
    return requireRegisteredDriver(
      selected,
      "The selected Driver is unavailable or no longer matches its capability.",
    ).driver as DriverFor<Capability>;
  }

  selectedCredentialDeliveryOwner(): InstalledDriver {
    const delivery = this.selections.get("credential_proxy");
    const owner = delivery?.owner;
    if (!owner || owner.require("credential_proxy") !== delivery.driver) {
      throw new DriverSelectionError(
        "Credential delivery requires its selected Driver registration.",
      );
    }
    return owner;
  }

  backendDrivers(): Partial<Record<DriverCapability, Driver>> {
    if (this.selections.has("credential_proxy")) {
      this.selectedCredentialDeliveryOwner();
    }
    return Object.fromEntries(
      [...this.selections.entries()].map(([capability, selection]) => [
        capability,
        selection.driver,
      ]),
    );
  }

  namespaceLifecycle(selectCompute: () => ComputeDriver): {
    compute: ComputeDriver;
    participants: readonly NamespaceLifecycleParticipant[];
  } {
    const owners = [
      ...this.selections.values(),
      ...this.pluginRegistrations,
      ...this.channelRegistrations,
    ].map((selected) => {
      if (!unchangedDriver(selected)) {
        throw new DriverSelectionError("A selected Namespace lifecycle Driver changed identity.");
      }
      return selected.owner ?? selected.driver;
    });
    const compute = selectCompute();
    return {
      compute,
      participants: selectedNamespaceLifecycle(
        owners,
        this.dependencies.namespaceLifecycleBindings,
      ),
    };
  }

  configurationDriverSelected(capability: DriverCapability, id: string): boolean {
    if (capability === "plugin" || capability === "channel") {
      const listed = capability === "plugin" ? this.pluginRegistrations : this.channelRegistrations;
      return listed.some((entry) => entry.id === id);
    }
    return this.selections.get(capability)?.id === id;
  }

  enabledPluginDrivers(): readonly PluginDriver[] {
    return this.pluginRegistrations.map((entry) => {
      if (!unchangedDriver(entry)) {
        throw new DependencyUnavailableError("A configured Plugin Driver is unavailable.");
      }
      return entry.driver as PluginDriver;
    });
  }

  pluginDriver(harnessId: string, selection?: PluginDesiredState): PluginDriver {
    const drivers = this.enabledPluginDrivers();
    const primary = drivers.find((driver) => driver.harnessId === harnessId);
    const harness = { id: harnessId, mode: "dedicated" } as const;
    const owners = new Set<PluginDriver | undefined>();
    for (const id of Object.keys(selection ?? {})) {
      // The default Driver handles IDs from its external catalog.
      owners.add(catalogOwner(drivers, harness, id) ?? primary);
      if (owners.size > 1) {
        throw new ConfigurationHarnessError(
          `Plugin ${id} cannot be combined with selections from another Plugin Driver.`,
        );
      }
    }
    const [owner] = owners;
    const driver = owners.size ? owner : (primary ?? combinedPluginDriver(drivers, harnessId));
    if (!driver) {
      if (selection && drivers.length > 0) {
        throw new ConfigurationHarnessError(
          `No Plugin Driver is enabled for the ${harnessId} Harness. Remove the Agent's plugins or enable its catalog.`,
        );
      }
      throw new NotImplementedError(
        "agent_plugins.driver",
        "No selected Plugin Driver can represent Agent plugin configuration.",
      );
    }
    return driver;
  }

  private applyDriverSelection<Capability extends DriverCapability>(
    selectedCapability: Capability,
    selected: RegisteredDriver,
  ): DriverFor<Capability> {
    const proposed = new Map(this.selections);
    proposed.set(selectedCapability, selected);
    this.applyLifecycleDrivers(proposed, [
      ...this.pluginRegistrations,
      ...this.channelRegistrations,
    ]);
    this.selections.set(selectedCapability, selected);
    return selected.driver as DriverFor<Capability>;
  }

  private applyLifecycleDrivers(
    proposed: ReadonlyMap<DriverCapability, RegisteredDriver>,
    listed: readonly RegisteredDriver[],
  ): void {
    const namespaceParticipants = selectedNamespaceLifecycle(
      [...proposed.values(), ...listed].map((entry) => entry.owner ?? entry.driver),
      this.dependencies.namespaceLifecycleBindings,
    );
    const lifecycleDrivers = this.lifecycleDrivers(proposed, listed);
    const compute = proposed.get("compute");
    if (compute !== undefined) {
      if (!unchangedDriver(compute)) {
        throw new DriverSelectionError("The selected compute Driver identity has changed.");
      }
      const selectedCompute = compute.driver as ComputeDriver;
      if (
        namespaceParticipants.some(({ hooks }) => hooks.deleteNamespace !== undefined) &&
        typeof selectedCompute.checkNamespaceDeletion !== "function"
      ) {
        throw new DriverSelectionError(
          "Namespace cleanup requires Compute deletion eligibility checks.",
        );
      }
      if (typeof selectedCompute.setLifecycleDrivers === "function") {
        selectedCompute.setLifecycleDrivers(lifecycleDrivers);
      } else if (lifecycleDrivers.length > 0) {
        throw new DriverSelectionError(
          "The selected compute Driver cannot accept selected lifecycle Drivers.",
        );
      }
    }
  }

  private lifecycleDrivers(
    selections: ReadonlyMap<DriverCapability, RegisteredDriver>,
    listed: readonly RegisteredDriver[],
  ): readonly Driver[] {
    const drivers = new Set<Driver>();
    for (const selected of [...selections.values(), ...listed]) {
      if (selected.capability === "compute") {
        continue;
      }
      if (!unchangedDriver(selected)) {
        throw new DriverSelectionError(
          "A selected lifecycle Driver no longer matches its registered identity.",
        );
      }
      const lifecycle = selected.owner ? selected.owner.lifecycleDriver : selected.driver;
      if (lifecycle?.computeLifecycleHooks !== undefined) {
        drivers.add(lifecycle);
      }
    }
    return Object.freeze([...drivers]);
  }
}
