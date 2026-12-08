package occcli

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
)

const defaultTimeoutSeconds = "30"

var dns1123LabelPattern = regexp.MustCompile(`^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$`)

func dns1123Label(name string) bool {
	return len(name) >= 1 && len(name) <= 63 && dns1123LabelPattern.MatchString(name)
}

// outputFormatsAnnotation lists the -o values a command accepts; the first replaces
// the global "table" default.
const outputFormatsAnnotation = "occ/output-formats"

// Version is set at link time by release packaging.
var Version = "dev"

type application struct {
	out            io.Writer
	url            string
	serviceKeyFile string
	caBundle       string
	timeoutSeconds string
	namespace      string
	output         string
	parsedTimeout  time.Duration
	ctx            context.Context
	// commandPath is the running command after "occ", such as "agent list".
	commandPath string
}

// New builds the OCC domain command tree.
func New(out, errOut io.Writer) *cobra.Command {
	app := &application{out: out}
	command := &cobra.Command{
		Use:           "occ",
		Short:         "Manage OpenClaw Control Plane resources",
		Version:       Version,
		SilenceErrors: true,
		SilenceUsage:  true,
		Args:          missingCommandArgs(signInCommands),
		// Runnable like commandGroup, so cobra checks Args and rejects an unknown
		// command instead of printing help and exiting 0.
		RunE: func(command *cobra.Command, _ []string) error {
			return command.Help()
		},
		PersistentPreRunE: func(command *cobra.Command, _ []string) error {
			app.ctx = command.Context()
			if printsTextOnly(command) {
				return nil
			}
			return app.validateOptions(command)
		},
	}
	command.SetOut(out)
	command.SetErr(errOut)
	command.SetVersionTemplate("occ {{.Version}}\n")
	command.SetHelpFunc(helpWithOutputFormats(command.HelpFunc()))

	flags := command.PersistentFlags()
	flags.StringVar(&app.url, "url", os.Getenv("OCC_URL"), "OCC endpoint URL")
	flags.StringVar(
		&app.serviceKeyFile,
		"service-key-file",
		os.Getenv("OCC_SERVICE_KEY_FILE"),
		"Bootstrap or service-key response file",
	)
	// --ca-bundle= is not refused like the flags in emptyFlagValues: it clears OCC_CA_BUNDLE.
	flags.StringVar(
		&app.caBundle,
		"ca-bundle",
		os.Getenv("OCC_CA_BUNDLE"),
		"Additional PEM trust bundle for the OCC endpoint",
	)
	flags.StringVar(
		&app.timeoutSeconds,
		"timeout-seconds",
		cmp.Or(os.Getenv("OCC_TIMEOUT_SECONDS"), defaultTimeoutSeconds),
		"Request timeout in seconds",
	)
	flags.StringVar(
		&app.namespace,
		"namespace",
		os.Getenv("OCC_NAMESPACE"),
		"Namespace scope for Configuration, Secret, Preset, credential source, ServiceAccount, IAM, and Agent operations",
	)
	flags.StringVarP(&app.output, "output", "o", "table", "Output format: table, json, or yaml")

	command.AddCommand(
		app.versionCommand(),
		app.installationCommand(),
		app.namespaceCommand(),
		app.iamCommand(),
		app.serviceKeyCommand(),
		app.configurationCommand(),
		app.secretCommand(),
		app.presetCommand(),
		app.credentialSourceCommand(),
		app.serviceAccountCommand(),
		app.agentCommand(),
		developmentCommand(),
	)
	command.InitDefaultHelpCmd()
	for _, child := range command.Commands() {
		if child.Name() == "help" {
			child.Run, child.RunE = nil, helpTopic
		}
	}
	app.addRefusalHints(command)
	return command
}

func (app *application) installationCommand() *cobra.Command {
	command := commandGroup("installation", "Inspect, install, and upgrade the singleton Installation")
	get := &cobra.Command{
		Use:   "get",
		Short: "Show the Installation",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			client, err := app.client()
			if err != nil {
				return err
			}
			installation, err := client.GetInstallation()
			if err != nil {
				return err
			}
			return app.printItems(installation, false, []column{
				{title: "ID", key: "id"},
				{title: "NAME", key: "name"},
				{title: "CREATED", key: "createdAt"},
			})
		},
	}
	deploymentInventory := &cobra.Command{
		Use:   "deployment-inventory",
		Short: "Show the complete authorized Agent deployment inventory",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			client, err := app.client()
			if err != nil {
				return err
			}
			result, err := client.GetInstallationDeploymentInventory()
			if err != nil {
				return err
			}
			return app.printItems(result, false, []column{
				{title: "INSTALLATION", key: "installationId"},
				{title: "NAMESPACES", key: "namespaces"},
			})
		},
	}
	command.AddCommand(get, deploymentInventory, app.installationInstallCommand(), app.installationMigrateValuesCommand(), app.installationHandoffCommand("doctor"), app.installationHandoffCommand("plan"), installationUpgradeCommand())
	return command
}

func (app *application) namespaceCommand() *cobra.Command {
	command := commandGroup("namespace", "Manage Namespaces")

	var existingNamespace string
	create := &cobra.Command{
		Use:   "create NAME",
		Short: "Create a Namespace",
		Args:  cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			// createNamespace existingNamespace: a DNS-1123 label of at most 63 characters.
			if command.Flags().Changed("existing-namespace") && !dns1123Label(existingNamespace) {
				return fmt.Errorf("--existing-namespace must be a DNS-1123 label of at most 63 characters")
			}
			client, err := app.client()
			if err != nil {
				return err
			}
			namespace, err := client.CreateNamespace(args[0], existingNamespace)
			if err != nil {
				if lostMutationReply(err) {
					notices := command.ErrOrStderr()
					fmt.Fprintln(notices, "Namespace creation outcome is unconfirmed. Do not resend the create request.")
					fmt.Fprintln(notices, "Keep the same connection options. Run occ namespace list, then use occ namespace get ID with the ID of a matching Namespace.")
					fmt.Fprintln(notices, "The request may still commit, and permissions may hide the Namespace. If you cannot confirm the outcome, ask an Installation administrator to check the audit log.")
				}
				return err
			}
			return app.printNamespace(namespace, false)
		},
	}
	create.Flags().StringVar(
		&existingNamespace,
		"existing-namespace",
		"",
		"Adopt this existing Kubernetes namespace",
	)

	list := &cobra.Command{
		Use:   "list",
		Short: "List authorized Namespaces",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			client, err := app.client()
			if err != nil {
				return err
			}
			namespaces, err := client.ListNamespaces()
			if err != nil {
				return err
			}
			return app.printNamespace(namespaces, true)
		},
	}

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show a Namespace",
		Args:  idArgs(namespaceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			client, err := app.client()
			if err != nil {
				return err
			}
			namespace, err := client.GetNamespace(args[0])
			if err != nil {
				return err
			}
			return app.printNamespace(namespace, false)
		},
	}

	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Begin deleting an empty Namespace",
		Long: "Begin deleting an empty Namespace. A deleted Namespace's name stays reserved:\n" +
			"a new Namespace cannot reuse it.",
		Args: idArgs(namespaceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			client, err := app.client()
			if err != nil {
				return err
			}
			namespace, err := client.DeleteNamespace(args[0])
			if err != nil {
				return err
			}
			return app.printNamespace(namespace, false)
		},
	}

	command.AddCommand(create, list, get, deleteCommand)
	return command
}

func (app *application) configurationCommand() *cobra.Command {
	command := commandGroup("configuration", "Manage Configurations in the selected Namespace")
	command.Args = missingCommandArgs(map[string]string{
		"list": "occ has no configuration list; the CONFIGURATION column of \"occ agent list\" shows each Agent's Configuration ID.",
	})

	var createFile string
	create := &cobra.Command{
		Use:     "create",
		Short:   "Create a Configuration from a JSON document",
		Example: configurationCreateExample,
		Args:    cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, body, client, err := app.namespaceJSONClient(createFile)
			if err != nil {
				return err
			}
			configuration, err := client.CreateConfiguration(namespace, body)
			if err != nil {
				return err
			}
			return app.printConfiguration(configuration)
		},
	}
	create.Flags().StringVar(&createFile, "file", "", "JSON document path")
	_ = create.MarkFlagRequired("file")

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show a Configuration",
		Args:  idArgs(configurationIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			configuration, err := client.GetConfiguration(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printConfiguration(configuration)
		},
	}

	var updateFile string
	update := &cobra.Command{
		Use:     "update ID",
		Short:   "Update a Configuration from a JSON document",
		Example: configurationUpdateExample,
		Args:    idArgs(configurationIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, body, client, err := app.namespaceJSONClient(updateFile)
			if err != nil {
				return err
			}
			configuration, err := client.UpdateConfiguration(namespace, args[0], body)
			if err != nil {
				return err
			}
			return app.printConfiguration(configuration)
		},
	}
	update.Flags().StringVar(&updateFile, "file", "", "JSON document path")
	_ = update.MarkFlagRequired("file")

	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Delete an unreferenced Configuration",
		Args:  idArgs(configurationIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if err := client.DeleteConfiguration(namespace, args[0]); err != nil {
				return err
			}
			return app.printDeletion("configuration", args[0])
		},
	}

	command.AddCommand(create, get, update, deleteCommand)
	return command
}

func (app *application) secretCommand() *cobra.Command {
	command := commandGroup("secret", "Manage Secrets in the selected Namespace")

	var createFile string
	create := &cobra.Command{
		Use:     "create",
		Short:   "Create a Secret from a JSON document",
		Example: secretCreateExample,
		Args:    cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, body, client, err := app.namespaceJSONClient(createFile)
			if err != nil {
				return err
			}
			secret, err := client.CreateSecret(namespace, body)
			if err != nil {
				return err
			}
			return app.printSecret(secret, false)
		},
	}
	create.Flags().StringVar(&createFile, "file", "", "JSON document path")
	_ = create.MarkFlagRequired("file")

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show Secret metadata and the resources that reference it",
		Args:  idArgs(secretIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			secret, err := client.GetSecret(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printSecretDetail(secret)
		},
	}

	var updateFile string
	update := &cobra.Command{
		Use:   "update ID",
		Short: "Update a Secret from a JSON document",
		Args:  idArgs(secretIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, body, client, err := app.namespaceJSONClient(updateFile)
			if err != nil {
				return err
			}
			secret, err := client.UpdateSecret(namespace, args[0], body)
			if err != nil {
				return err
			}
			return app.printSecret(secret, false)
		},
	}
	update.Flags().StringVar(&updateFile, "file", "", "JSON document path")
	_ = update.MarkFlagRequired("file")

	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Delete an unbound Secret",
		Args:  idArgs(secretIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if err := client.DeleteSecret(namespace, args[0]); err != nil {
				return err
			}
			return app.printDeletion("secret", args[0])
		},
	}

	list := &cobra.Command{
		Use:   "list",
		Short: "List Secret metadata",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			secrets, err := client.ListSecrets(namespace)
			if err != nil {
				return err
			}
			return app.printSecret(secrets, true)
		},
	}

	command.AddCommand(create, list, get, update, deleteCommand)
	return command
}

func (app *application) presetCommand() *cobra.Command {
	command := commandGroup("preset", "Manage Agent Presets in the selected Namespace")

	list := &cobra.Command{
		Use:   "list",
		Short: "List readable Presets",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			presets, err := client.ListPresets(namespace)
			if err != nil {
				return err
			}
			return app.printPreset(presets, true)
		},
	}

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show a Preset; -o json or -o yaml includes its template",
		Args:  idArgs(presetIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			preset, err := client.GetPreset(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printPreset(preset, false)
		},
	}

	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Delete a Preset; Agents and Configurations created from it are unchanged",
		Args:  idArgs(presetIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if err := client.DeletePreset(namespace, args[0]); err != nil {
				return err
			}
			return app.printDeletion("preset", args[0])
		},
	}

	command.AddCommand(list, get, deleteCommand)
	return command
}

func (app *application) credentialSourceCommand() *cobra.Command {
	command := commandGroup(
		"credential-source",
		"Manage credential sources maintained by TokenService",
	)

	var createFile string
	create := &cobra.Command{
		Use:     "create",
		Short:   "Register a static credential source from a JSON document",
		Example: credentialSourceCreateExample,
		Args:    cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, body, client, err := app.namespaceJSONClient(createFile)
			if err != nil {
				return err
			}
			source, err := client.CreateCredentialSource(namespace, body)
			if err != nil {
				return err
			}
			return app.printCredentialSource(source, false)
		},
	}
	create.Flags().StringVar(&createFile, "file", "", "JSON document path")
	_ = create.MarkFlagRequired("file")

	list := &cobra.Command{
		Use:   "list",
		Short: "List readable credential sources",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			sources, err := client.ListCredentialSources(namespace)
			if err != nil {
				return err
			}
			return app.printCredentialSource(sources, true)
		},
	}

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show a credential source and its available status",
		Long:  "Show a credential source and its available status. Use -o json or -o yaml to inspect nonsecret OAuth consent details.",
		Args:  idArgs(credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			source, err := client.GetCredentialSource(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printCredentialSource(source, false)
		},
	}

	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Delete a credential source and retire its credential",
		Args:  idArgs(credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if err := client.DeleteCredentialSource(namespace, args[0]); err != nil {
				return err
			}
			return app.printDeletion("credential-source", args[0])
		},
	}

	var updateFile string
	update := &cobra.Command{
		Use:     "update ID",
		Short:   "Update a static credential source from a JSON document",
		Example: credentialSourceUpdateExample,
		Args:    idArgs(credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, body, client, err := app.namespaceJSONClient(updateFile)
			if err != nil {
				return err
			}
			source, err := client.UpdateCredentialSource(namespace, args[0], body)
			if err != nil {
				return err
			}
			return app.printCredentialSource(source, false)
		},
	}
	update.Flags().StringVar(
		&updateFile,
		"file",
		"",
		"JSON document with secret, config, or both",
	)
	_ = update.MarkFlagRequired("file")

	rotate := &cobra.Command{
		Use:   "rotate ID",
		Short: "Renew an OAuth or GitHub App installation credential source",
		Args:  idArgs(credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			source, err := client.RotateCredentialSource(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printCredentialSource(source, false)
		},
	}

	command.AddCommand(create, list, get, update, rotate, deleteCommand)
	return command
}

func (app *application) serviceAccountCommand() *cobra.Command {
	command := commandGroup("service-account", "Manage ServiceAccounts in the selected Namespace")

	list := &cobra.Command{
		Use:   "list",
		Short: "List ServiceAccounts",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			accounts, err := client.ListServiceAccounts(namespace)
			if err != nil {
				return err
			}
			return app.printItems(accounts, true, []column{
				{title: "ID", key: "id"},
				{title: "NAME", key: "name"},
			})
		},
	}

	var force bool
	deleteCommand := &cobra.Command{
		Use:   "delete ID",
		Short: "Delete an unreferenced ServiceAccount",
		Long: "Delete an unreferenced ServiceAccount, revoking its issued access token.\n" +
			"--force also deletes an account whose token no ChatGPT Backend can revoke, because\n" +
			"the Backend is gone; a ChatGPT workspace administrator must then revoke it at the provider.\n" +
			"With a ChatGPT Backend configured, --force changes nothing: the token is revoked.",
		Args: idArgs(serviceAccountIDArg),
		RunE: func(command *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			unrevoked, err := client.DeleteServiceAccount(namespace, args[0], force)
			if err != nil {
				return err
			}
			if unrevoked == nil {
				return app.printDeletion("service account", args[0])
			}
			return app.printUnrevokedServiceAccountDeletion(command.ErrOrStderr(), args[0], unrevoked)
		},
	}
	deleteCommand.Flags().BoolVar(
		&force,
		"force",
		false,
		"Delete even if no ChatGPT Backend can revoke the account's access token",
	)

	command.AddCommand(list, deleteCommand)
	return command
}

func (app *application) agentCommand() *cobra.Command {
	command := commandGroup("agent", "Manage Agents in the selected Namespace")

	var createFile string
	create := &cobra.Command{
		Use:     "create",
		Short:   "Create an Agent from a JSON document",
		Example: agentCreateExample,
		Args:    cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, body, client, err := app.namespaceJSONClient(createFile)
			if err != nil {
				return err
			}
			agent, err := client.CreateAgent(namespace, body)
			if err != nil {
				return err
			}
			return app.printAgent(agent, false)
		},
	}
	create.Flags().StringVar(&createFile, "file", "", "JSON document path")
	_ = create.MarkFlagRequired("file")

	list := &cobra.Command{
		Use:   "list",
		Short: "List Agents",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			agents, err := client.ListAgents(namespace)
			if err != nil {
				return err
			}
			return app.printAgent(agents, true)
		},
	}

	get := &cobra.Command{
		Use:   "get ID",
		Short: "Show an Agent",
		Args:  idArgs(agentIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			agent, err := client.GetAgent(namespace, args[0])
			if err != nil {
				return err
			}
			if err := app.printAgent(agent, false); err != nil {
				return err
			}
			if app.output != "table" {
				return nil
			}
			return app.printAgentHarness(client, namespace, args[0], agent)
		},
	}

	var updateFile string
	update := &cobra.Command{
		Use:     "update ID",
		Short:   "Update an Agent's draft from a JSON document",
		Example: agentUpdateExample,
		Args:    idArgs(agentIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, body, client, err := app.namespaceJSONClient(updateFile)
			if err != nil {
				return err
			}
			agent, err := client.UpdateAgent(namespace, args[0], body)
			if err != nil {
				return err
			}
			return app.printAgent(agent, false)
		},
	}
	update.Flags().StringVar(&updateFile, "file", "", "JSON document path")
	_ = update.MarkFlagRequired("file")

	const developmentHelp = "Allow this deployment to run Embedded, without a Sandbox, or with credentials that Agent tools can copy. Use test credentials only."
	var development bool
	var harnessOverridesFile, retainedHarnessRevision string
	deploy := &cobra.Command{
		Use:   "deploy ID",
		Short: "Deploy an Agent and create an immutable revision",
		Long: "Deploy an Agent. Each accepted request creates an immutable revision.\n\n" +
			"For a first deployment, deploy-first checks the Configuration ID and generation\n" +
			"you reviewed. See \"occ agent deploy-first --help\" before you deploy.\n\n" +
			"If deploy-first times out, follow its recovery instructions or see\n" +
			"\"occ agent recover-first-deployment --help\". Use the original caller,\n" +
			"Installation, Namespace and deployment inputs. A missing receipt can mean\n" +
			"the request is still in progress.\n\n" +
			"If ordinary deploy times out, loses the reply, or returns HTTP 408 or 5xx,\n" +
			"OCC may still create the revision. Do not retry while the outcome is unknown,\n" +
			"even after a Retry-After delay. Run \"occ agent revisions ID\". If you can\n" +
			"identify your revision, run \"occ agent deployment-status ID REVISION_ID\".",
		Args: idArgs(agentIDArg),
		RunE: func(command *cobra.Command, args []string) error {
			namespace, err := app.requiredNamespace()
			if err != nil {
				return err
			}
			client, err := app.client()
			if err != nil {
				return err
			}
			overrides := map[string]any{}
			if harnessOverridesFile != "" {
				value, err := readJSON(harnessOverridesFile)
				if err != nil {
					return err
				}
				if err := json.Unmarshal(value, &overrides); err != nil || overrides == nil {
					return fmt.Errorf("Harness overrides must be a JSON object")
				}
			}
			if retainedHarnessRevision != "" {
				if err := revisionIDArg.check(retainedHarnessRevision, namespace); err != nil {
					return err
				}
				overrides, err = readRetainedHarnessOverrides(client, namespace, args[0], retainedHarnessRevision, command.ErrOrStderr())
				if err != nil {
					return err
				}
			}
			revision, err := client.DeployAgent(namespace, args[0], overrides, development)
			if err != nil {
				return ordinaryDeployFailure(command.ErrOrStderr(), namespace, args[0], err)
			}
			if err := app.printItems(revision, false, []column{
				{title: "ID", key: "id"},
				{title: "REVISION", key: "revision"},
				{title: "AGENT", key: "agentId"},
				{title: "CONFIGURATION", key: "configurationId"},
			}); err != nil {
				return err
			}
			unreadableRevisionNotice(client, command.ErrOrStderr(), namespace, args[0], revision)
			return nil
		},
	}
	deploy.Flags().BoolVar(&development, "development", false, developmentHelp)
	deploy.Flags().StringVar(&harnessOverridesFile, "harness-overrides", "", "JSON file containing requested Harness overrides")
	deploy.Flags().StringVar(&retainedHarnessRevision, "retain-harness-overrides", "", "Revision ID whose requested Harness overrides to submit")
	deploy.MarkFlagsMutuallyExclusive("harness-overrides", "retain-harness-overrides")
	firstDeploymentCommand := func(recoverOnly bool) *cobra.Command {
		var intent occclient.FirstDeploymentIntent
		var firstDevelopment bool
		var generation string
		var overridesFile string
		name, description := "deploy-first", "Deploy exactly the reviewed Configuration, only if never deployed"
		if recoverOnly {
			name, description = "recover-first-deployment", "Read an exact first-deployment receipt without deploying"
		}
		cmd := &cobra.Command{
			Use:   name + " ID",
			Short: description,
			Args:  idArgs(agentIDArg),
			RunE: func(command *cobra.Command, args []string) error {
				namespace, err := app.requiredNamespace()
				if err != nil {
					return err
				}
				parsed, err := strconv.ParseInt(generation, 10, 64)
				if err != nil || strconv.FormatInt(parsed, 10) != generation {
					return fmt.Errorf("--generation must be a canonical positive decimal integer")
				}
				if overridesFile != "" {
					value, err := readJSON(overridesFile)
					if err != nil {
						return err
					}
					if err := json.Unmarshal(value, &intent.HarnessOverrides); err != nil || intent.HarnessOverrides == nil {
						return fmt.Errorf("Harness overrides must be a JSON object")
					}
				}
				if command.Flags().Changed("development") {
					intent.Development = &firstDevelopment
				}
				intent.ExpectedGeneration = parsed
				if err := intent.Validate(); err != nil {
					return err
				}

				client, err := app.client()
				if err != nil {
					return err
				}
				var receipt any
				if recoverOnly {
					receipt, err = client.RecoverAgentFirstDeployment(namespace, args[0], intent)
				} else {
					receipt, err = client.DeployAgentFirst(namespace, args[0], intent)
				}
				if err != nil {
					if !recoverOnly {
						app.firstDeploymentRecoveryNotice(command.ErrOrStderr(), namespace, args[0], intent, err, overridesFile)
					}
					return err
				}
				if receipt == nil {
					_, noticeErr := fmt.Fprintln(command.ErrOrStderr(), "No matching admission found. An in-flight request may still commit; this does not prove failure.")
					if app.output == "table" {
						// The notice is the entire result in table mode.
						if noticeErr != nil {
							return fmt.Errorf("write first-deployment recovery notice to stderr: %w; restore stderr and repeat this recover-first-deployment command", noticeErr)
						}
						return nil
					}
				}
				return app.printItems(receipt, false, []column{
					{title: "REVISION", key: "revisionId"}, {title: "AGENT", key: "agentId"},
					{title: "CONFIGURATION", key: "configurationId"}, {title: "GENERATION", key: "configurationGeneration"},
				})
			},
		}
		help := developmentHelp
		if recoverOnly {
			help = "Match the development choice of the original deployment"
		}
		cmd.Flags().BoolVar(&firstDevelopment, "development", false, help)
		cmd.Flags().StringVar(&overridesFile, "harness-overrides", "", "JSON file containing the same requested Harness overrides for deployment and recovery")
		cmd.Flags().StringVar(&intent.Key, "key", "", "Stable nonsecret intent key")
		cmd.Flags().StringVar(&intent.ExpectedConfigurationID, "configuration", "", "Reviewed Configuration ID")
		cmd.Flags().StringVar(&generation, "generation", "", "Reviewed Configuration generation (canonical positive decimal)")
		for _, flag := range []string{"key", "configuration", "generation"} {
			_ = cmd.MarkFlagRequired(flag)
		}
		return cmd
	}
	var checkRetainedHarnessOverrides bool
	revision := &cobra.Command{
		Use:   "revision AGENT_ID REVISION_ID",
		Short: "Read one exact Agent revision and its saved settings",
		Args:  idArgs(agentIDArg, revisionIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			if checkRetainedHarnessOverrides && app.output != "json" {
				return fmt.Errorf("--check-retain-harness-overrides requires --output json")
			}
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if checkRetainedHarnessOverrides {
				if _, err := readRetainedHarnessOverrides(client, namespace, args[0], args[1], io.Discard); err != nil {
					return err
				}
				return app.printStructured(map[string]any{
					"id":                        args[1],
					"namespaceId":               namespace,
					"agentId":                   args[0],
					"canRetainHarnessOverrides": true,
				})
			}
			value, err := client.GetAgentRevision(namespace, args[0], args[1])
			if err != nil {
				return err
			}
			return app.printBrowsingItems(value, false, []column{
				{title: "ID", key: "id"},
				{title: "REVISION", key: "revision"},
				{title: "CONFIGURATION", key: "configurationId"},
				{title: "GENERATION", key: "configurationGeneration"},
			})
		},
	}
	revision.Flags().BoolVar(&checkRetainedHarnessOverrides, "check-retain-harness-overrides", false, "Check whether the exact revision's requested Harness overrides can be retained")
	_ = revision.Flags().MarkHidden("check-retain-harness-overrides")
	var revisionLimit int
	var revisionCursor string
	revisions := &cobra.Command{
		Use:   "revisions AGENT_ID",
		Short: "List an Agent's immutable revisions (deployment IDs), newest first, one page at a time",
		Args:  idArgs(agentIDArg),
		RunE: func(command *cobra.Command, args []string) error {
			if command.Flags().Changed("limit") && (revisionLimit < 1 || revisionLimit > 100) {
				return fmt.Errorf("--limit must be between 1 and 100")
			}
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			page, err := client.ListAgentRevisions(namespace, args[0], revisionLimit, revisionCursor)
			if err != nil {
				return err
			}
			rows, err := describeAgentRevisions(client, namespace, args[0], page.Revisions)
			if err != nil {
				return err
			}
			if err := app.printAgentRevisionList(rows); err != nil {
				return err
			}
			if page.NextCursor != "" {
				flags := command.Flags()
				if flags.Changed("url") || flags.Changed("service-key-file") || flags.Changed("ca-bundle") ||
					flags.Changed("timeout-seconds") || flags.Changed("output") {
					return noticef(command.ErrOrStderr(), "notice: older revisions may exist; repeat the same command and set --cursor %s", page.NextCursor)
				}
				limit := ""
				if flags.Changed("limit") {
					limit = fmt.Sprintf(" --limit %d", revisionLimit)
				}
				return noticef(command.ErrOrStderr(), "notice: older revisions may exist; run \"occ --namespace %s agent revisions %s%s --cursor %s\"", namespace, args[0], limit, page.NextCursor)
			}
			return nil
		},
	}
	revisions.Flags().IntVar(&revisionLimit, "limit", 0, "revisions per page, 1 to 100 (default 50)")
	revisions.Flags().StringVar(&revisionCursor, "cursor", "", "continue from the cursor a previous page printed")
	deploymentStatus := &cobra.Command{
		Use:   "deployment-status AGENT_ID [DEPLOYMENT_ID]",
		Short: "Show durable status for one Agent deployment, by default the latest revision you can read",
		Args:  idArgs(agentIDArg, optionalID(revisionIDArg)),
		RunE: func(command *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			var deploymentID string
			var number float64
			if len(args) == 2 {
				deploymentID = args[1]
			} else {
				if deploymentID, number, err = latestReadableRevision(client, namespace, args[0]); err != nil {
					if errors.Is(err, errNoReadableRevisions) {
						err = noReadableRevisionsError(client, namespace, args[0], fmt.Sprintf("agent %s has no revision you can read", args[0]), "")
					}
					return err
				}
			}
			deployment, err := client.GetAgentDeployment(namespace, args[0], deploymentID)
			if err != nil {
				return err
			}
			agent, _ := client.GetAgent(namespace, args[0])
			resource, _ := agent.(map[string]any)
			if len(args) == 1 {
				defaultDeploymentNotice(client, command.ErrOrStderr(), namespace, args[0], deploymentID, number, resource)
			}
			return app.printDeploymentStatus(deployment, resource)
		},
	}
	var expectedActiveRevisionID string
	stop := &cobra.Command{
		Use:   "stop ID",
		Short: "Stop an Agent while retaining its revision history and persistent state",
		Long: "Stop an Agent while retaining its revision history and persistent state.\n" +
			"The stop is asynchronous: the Agent's runtime shuts down in the background.\n" +
			"With --if-active-revision, OCC checks at admission that the Agent is set to run and the exact revision is active, newest, and successfully deployed.\n" +
			"There is no start command; run \"occ agent deploy ID\" to start the Agent again with a new revision.",
		Args: idArgs(agentIDArg),
		RunE: func(command *cobra.Command, args []string) error {
			if command.Flags().Changed("if-active-revision") {
				if err := revisionIDArg.check(expectedActiveRevisionID, app.namespace); err != nil {
					return fmt.Errorf("--if-active-revision: %w", err)
				}
			}
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			agent, err := client.StopAgent(namespace, args[0], expectedActiveRevisionID)
			if err != nil {
				return err
			}
			resource, _ := agent.(map[string]any)
			if resource["id"] != args[0] || resource["namespaceId"] != namespace || resource["desiredRuntimeState"] != "stopped" ||
				(expectedActiveRevisionID != "" && resource["activeRevisionId"] != expectedActiveRevisionID) {
				return fmt.Errorf("OCC returned an invalid Agent stop response; the stop outcome is unknown. Run \"occ --namespace %s agent get %s\" to check the Agent's state", namespace, args[0])
			}
			if err := app.printAgent(agent, false); err != nil {
				return err
			}
			_, err = fmt.Fprintf(command.ErrOrStderr(), "notice: stop requested; run \"occ --namespace %s agent deploy %s\" to start the Agent again\n", namespace, args[0])
			return err
		},
	}
	stop.Flags().StringVar(&expectedActiveRevisionID, "if-active-revision", "", "Request stop only for the exact active, newest, successfully deployed revision ID")
	deleteAgent := &cobra.Command{
		Use:   "delete ID",
		Short: "Begin asynchronous Agent deletion",
		Args:  idArgs(agentIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			agent, err := client.DeleteAgent(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printAgent(agent, false)
		},
	}

	command.AddCommand(
		create,
		list,
		get,
		update,
		deploy,
		firstDeploymentCommand(false),
		firstDeploymentCommand(true),
		revision,
		revisions,
		deploymentStatus,
		stop,
		deleteAgent,
		app.agentRuntimeCredentialsCommand(),
		app.agentCredentialWithdrawalCommand(),
		app.agentRuntimeCommand(),
		app.agentLogsCommand(),
		app.agentPolicyCommand(),
	)
	return command
}

// readRetainedHarnessOverrides reads the Harness overrides that an exact revision
// requested. OCC returns a revision whose saved settings it cannot decode with a
// read error instead of its settings. That happens for a revision saved before
// OCC recorded Harness settings, but also for other invalid or legacy saved
// state, so the read error alone does not say what the revision requested. The
// revision summary is not decoded as strictly and carries the overrides only
// when OCC recorded them: retain those, and retain none only when none were
// recorded.
func readRetainedHarnessOverrides(client *occclient.Client, namespace, agentID, revisionID string, notices io.Writer) (map[string]any, error) {
	previous, err := client.GetAgentRevision(namespace, agentID, revisionID)
	if err != nil {
		return nil, err
	}
	record, ok := previous.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("the selected revision is unavailable")
	}
	if !matchesRevisionIdentity(record, namespace, agentID, revisionID) {
		return nil, fmt.Errorf("OCC returned a revision that does not match the requested revision, Namespace, and Agent")
	}
	harness, ok := record["harness"].(map[string]any)
	if ok {
		overrides, ok := harness["overrides"].(map[string]any)
		if !ok {
			return nil, fmt.Errorf("the selected revision has no requested Harness overrides")
		}
		return overrides, nil
	}
	readError, unreadable := record["configurationReadError"].(map[string]any)
	if !unreadable {
		return nil, fmt.Errorf("the selected revision has no Harness settings")
	}
	code, _ := readError["code"].(string)
	field, _ := readError["field"].(string)
	number, _ := record["revision"].(float64)
	summary, err := revisionSummary(client, namespace, agentID, revisionID, number)
	if err != nil {
		return nil, err
	}
	summaryHarness, _ := summary["harness"].(map[string]any)
	if summaryHarness == nil {
		return nil, fmt.Errorf("revision %s has unreadable saved settings (%s: %s) and the Agent's revision list has no Harness summary for it, so its requested Harness overrides are unknown; pass them with --harness-overrides instead", revisionID, code, field)
	}
	recorded, present := summaryHarness["overrides"]
	if !present {
		noticef(notices, "notice: revision %s has unreadable saved settings (%s: %s) and records no Harness overrides, so none are retained; the deployment uses current Installation defaults.", revisionID, code, field)
		return map[string]any{}, nil
	}
	overrides, ok := recorded.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("revision %s has unreadable saved settings (%s: %s) and invalid recorded Harness overrides; pass them with --harness-overrides instead", revisionID, code, field)
	}
	noticef(notices, "notice: revision %s has unreadable saved settings (%s: %s); retaining the Harness overrides that its revision summary records.", revisionID, code, field)
	return overrides, nil
}

func matchesRevisionIdentity(record map[string]any, namespace, agentID, revisionID string) bool {
	return record["id"] == revisionID && record["namespaceId"] == namespace && record["agentId"] == agentID
}

// revisionSummary finds one revision in the Agent's revision list, newest first.
// It stops below the revision's number, or returns nil when the list does not
// include it.
func revisionSummary(client *occclient.Client, namespace, agentID, revisionID string, number float64) (map[string]any, error) {
	cursor := ""
	for {
		page, err := client.ListAgentRevisions(namespace, agentID, 100, cursor)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Revisions {
			summary, _ := item.(map[string]any)
			if summary["id"] == revisionID {
				if !matchesRevisionIdentity(summary, namespace, agentID, revisionID) {
					return nil, fmt.Errorf("OCC returned a revision summary that does not match the requested Namespace and Agent")
				}
				return summary, nil
			}
			if listed, ok := summary["revision"].(float64); ok && number > 0 && listed < number {
				return nil, nil
			}
		}
		if page.NextCursor == "" || page.NextCursor == cursor {
			return nil, nil
		}
		cursor = page.NextCursor
	}
}

// A lost connection or interrupted request can leave a mutation unconfirmed.
// Each command handles HTTP responses separately.
func lostMutationReply(err error) bool {
	var op *net.OpError
	if errors.As(err, &op) {
		return op.Op == "read" || op.Op == "write"
	}
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

func ordinaryDeployFailure(notices io.Writer, namespace, agentID string, err error) error {
	var unconfirmed *occclient.UnconfirmedDeployError
	if !errors.As(err, &unconfirmed) && !lostMutationReply(err) && !errors.Is(err, occclient.ErrInvalidDeploymentResponse) {
		return err
	}
	fmt.Fprintln(notices, "Deployment outcome is unconfirmed. Do not retry yet. Another deploy can create a second revision.")
	if unconfirmed != nil && unconfirmed.RequestID != "" {
		fmt.Fprintf(notices, "Agent audit lookup hint (request ID %s)\nIf you trust this OCC reply, ask an authorized reader to check the deployment event. A missing event does not make retrying safe.\n", unconfirmed.RequestID)
	}
	fmt.Fprintf(notices, "Keep the same connection options and use these read-only commands, replacing REVISION_ID with the matching revision ID.\n  occ --namespace %s agent revisions %s\n  occ --namespace %s agent deployment-status %s REVISION_ID\n", namespace, agentID, namespace, agentID)
	fmt.Fprintln(notices, "Your request may still commit, permissions may hide its revision, or another caller may deploy concurrently. Leave the outcome unresolved if you cannot identify your revision.")
	return err
}

func (app *application) firstDeploymentRecoveryNotice(notices io.Writer, namespace, agentID string, intent occclient.FirstDeploymentIntent, err error, overridesFile string) {
	var dial *net.OpError
	if errors.As(err, &dial) && dial.Op == "dial" {
		return
	}
	var apiErr *occclient.APIError
	if errors.As(err, &apiErr) && apiErr.Status < http.StatusInternalServerError && apiErr.Status != http.StatusRequestTimeout {
		return
	}
	// A lost or unreadable reply, timeout, or server failure does not establish
	// whether admission committed. Never turn this diagnostic into a retry.
	fmt.Fprintln(notices, "First-deployment outcome is unconfirmed. Before another deployment, read the original receipt with the same caller (the service-key file must still identify that caller):")
	quote := func(value string) string {
		return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
	}
	// Connection settings can contain shell metacharacters; the intent and IDs
	// have already passed their restricted-ASCII validation. No key value is read.
	options := ""
	if intent.Development != nil {
		options = " --development=" + strconv.FormatBool(*intent.Development)
	}
	if overridesFile != "" {
		options += " --harness-overrides " + quote(overridesFile)
	}
	fmt.Fprintf(notices, "  occ --url %s --service-key-file %s --ca-bundle %s --timeout-seconds %s --namespace %s agent recover-first-deployment %s --key %s --configuration %s --generation %d%s\n",
		quote(app.url), quote(app.serviceKeyFile), quote(app.caBundle), quote(app.timeoutSeconds), namespace, agentID, intent.Key, intent.ExpectedConfigurationID, intent.ExpectedGeneration, options)
}

// defaultDeploymentNotice says which revision deployment-status chose without
// an ID. Revision lists are permission-filtered, so the latest revision the
// caller can read may be an old failed one while the active revision is hidden.
func defaultDeploymentNotice(client *occclient.Client, notices io.Writer, namespace, agentID, latest string, number float64, resource map[string]any) {
	active, _ := resource["activeRevisionId"].(string)
	switch {
	case resource == nil:
		noticef(notices, "notice: showing revision %s, the latest revision you can read", latest)
		return
	case active == "":
		noticef(notices, "notice: showing revision %s, the latest revision you can read; agent %s has no active revision", latest, agentID)
		return
	case active == latest:
		noticef(notices, "notice: showing the active revision %s", latest)
		return
	}
	order, err := revisionOrder(client, namespace, agentID, active, number)
	var apiErr *occclient.APIError
	switch {
	case order != "":
		noticef(notices, "notice: showing revision %s, %s than the active revision %s; run \"occ --namespace %s agent deployment-status %s %s\" for the active revision", latest, order, active, namespace, agentID, active)
	case errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden:
		noticef(notices, "notice: showing revision %s, the latest revision you can read; the active revision %s is not readable with your permissions", latest, active)
	default:
		noticef(notices, "notice: showing revision %s, the latest revision you can read; the active revision is %s", latest, active)
	}
}

// describeAgentRevisions marks the Agent's active revision in each listed
// revision. Each summary already carries the deploymentStatus and
// deploymentErrorCode OCC read with the list, including for a revision whose
// saved settings are unreadable, so the CLI keeps them as OCC sent them.
func describeAgentRevisions(client *occclient.Client, namespace, agentID string, revisions []any) ([]any, error) {
	agent, err := client.GetAgent(namespace, agentID)
	if err != nil {
		return nil, err
	}
	resource, _ := agent.(map[string]any)
	activeID, _ := resource["activeRevisionId"].(string)
	rows := make([]any, 0, len(revisions))
	for _, item := range revisions {
		revision, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("OCC returned an invalid resource")
		}
		row := maps.Clone(revision)
		id, _ := revision["id"].(string)
		row["active"] = id != "" && id == activeID
		rows = append(rows, row)
	}
	return rows, nil
}

func (app *application) agentCredentialWithdrawalCommand() *cobra.Command {
	command := commandGroup(
		"credential-withdrawal",
		"Revoke a credential source from an Agent's active revision",
	)

	request := &cobra.Command{
		Use:   "request AGENT_ID SOURCE_ID",
		Short: "Request revocation; the worker revokes it from the running revision",
		Args:  idArgs(agentIDArg, credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			withdrawal, err := client.WithdrawAgentCredentialSource(namespace, args[0], args[1])
			if err != nil {
				return err
			}
			return app.printCredentialWithdrawal(withdrawal)
		},
	}

	get := &cobra.Command{
		Use:   "get AGENT_ID SOURCE_ID",
		Short: "Show whether the source is revoked and why a revocation is still pending",
		Args:  idArgs(agentIDArg, credentialSourceIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			found, err := client.GetAgentCredentialWithdrawal(namespace, args[0], args[1])
			if err != nil {
				return err
			}
			return app.printCredentialWithdrawal(found)
		},
	}

	command.AddCommand(request, get)
	return command
}

func (app *application) agentRuntimeCredentialsCommand() *cobra.Command {
	command := commandGroup("runtime-credentials", "Manage generated Agent runtime credentials")

	get := &cobra.Command{
		Use:   "get AGENT_ID",
		Short: "Show runtime credential metadata",
		Args:  idArgs(agentIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			credentials, err := client.GetAgentRuntimeCredentials(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printRuntimeCredentials(credentials)
		},
	}

	provision := &cobra.Command{
		Use:   "provision AGENT_ID",
		Short: "Provision initial runtime credentials with an empty request body",
		Args:  idArgs(agentIDArg),
		RunE: func(_ *cobra.Command, args []string) error {
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			credentials, err := client.ProvisionAgentRuntimeCredentials(namespace, args[0])
			if err != nil {
				return err
			}
			return app.printRuntimeCredentials(credentials)
		},
	}

	command.AddCommand(get, provision)
	return command
}

// helpOnlyAnnotation marks a command whose only action is printing its help.
const helpOnlyAnnotation = "occ/help-only"

func commandGroup(use, short string) *cobra.Command {
	return &cobra.Command{
		Use:         use,
		Short:       short,
		Args:        missingCommandArgs(nil),
		Annotations: map[string]string{helpOnlyAnnotation: "true"},
		RunE: func(command *cobra.Command, _ []string) error {
			return command.Help()
		},
	}
}

// signInCommands are commands people try first that occ does not have: it
// authenticates with a service key file only (finding D745).
var signInCommands = func() map[string]string {
	const signIn = "occ has no sign-in command: it uses a service key file. Set OCC_SERVICE_KEY_FILE to the key an Installation administrator issued you."
	return map[string]string{"login": signIn, "auth": signIn, "device-login": signIn, "whoami": signIn}
}()

// missingCommandArgs refuses positional arguments like cobra.NoArgs, but a
// command name in missing gets its own explanation after cobra's text, and a
// one-letter typo of a subcommand gets a suggestion (finding D765).
func missingCommandArgs(missing map[string]string) cobra.PositionalArgs {
	return func(command *cobra.Command, args []string) error {
		if len(args) > 0 {
			if explanation, ok := missing[args[0]]; ok {
				return fmt.Errorf("unknown command %q for %q. %s", args[0], command.CommandPath(), explanation)
			}
			if suggestion := suggestSubcommand(command, args[0]); suggestion != "" {
				return fmt.Errorf("unknown command %q for %q; did you mean %q?", args[0], command.CommandPath(), command.CommandPath()+" "+suggestion)
			}
		}
		return cobra.NoArgs(command, args)
	}
}

// suggestSubcommand returns the subcommand a typo most likely meant, or "".
// It suggests only a name one edit away ("lst" for "list", never "get"), or
// else the one name that a typed prefix of at least two characters starts
// ("de" alone matches both delete and deploy, so it gets nothing). An empty
// argument is never one edit from a name and is too short for a prefix.
func suggestSubcommand(command *cobra.Command, typed string) string {
	var prefixed []string
	for _, child := range command.Commands() {
		if !child.IsAvailableCommand() {
			continue
		}
		if editDistance(typed, child.Name()) <= 1 {
			return child.Name()
		}
		if len(typed) >= 2 && strings.HasPrefix(child.Name(), typed) {
			prefixed = append(prefixed, child.Name())
		}
	}
	if len(prefixed) == 1 {
		return prefixed[0]
	}
	return ""
}

// editDistance is the Levenshtein distance between two command names.
func editDistance(a, b string) int {
	previous := make([]int, len(b)+1)
	for j := range previous {
		previous[j] = j
	}
	for i := 1; i <= len(a); i++ {
		current := make([]int, len(b)+1)
		current[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			current[j] = min(previous[j]+1, current[j-1]+1, previous[j-1]+cost)
		}
		previous = current
	}
	return previous[len(b)]
}

// printsTextOnly reports commands that never call OCC: the root and command
// groups, which print their help, the help command, and shell completion. An
// invalid OCC_TIMEOUT_SECONDS or -o must not stop them.
func printsTextOnly(command *cobra.Command) bool {
	if !command.HasParent() || command.Annotations[helpOnlyAnnotation] != "" {
		return true
	}
	if command.Parent() != command.Root() {
		// Cobra's "completion bash" and its siblings.
		return command.Parent().Name() == "completion" && command.Parent().Parent() == command.Root()
	}
	switch command.Name() {
	case "help", "completion", cobra.ShellCompRequestCmd, cobra.ShellCompNoDescRequestCmd:
		return true
	}
	return false
}

// helpTopic is the help command's action. Cobra's own prints the closest
// command's help and exits 0 for a mistyped topic; this one fails instead.
func helpTopic(command *cobra.Command, args []string) error {
	target, rest, err := command.Root().Find(args)
	if err != nil {
		return err
	}
	if len(rest) > 0 {
		message := fmt.Sprintf("unknown help topic %q", strings.Join(args, " "))
		if target.SuggestionsMinimumDistance <= 0 {
			target.SuggestionsMinimumDistance = 2 // cobra's default for unknown commands
		}
		if suggestions := target.SuggestionsFor(rest[0]); len(suggestions) > 0 {
			topic := append(strings.Fields(target.CommandPath())[1:], suggestions[0])
			return fmt.Errorf("%s; did you mean %q?", message, strings.Join(topic, " "))
		}
		return fmt.Errorf("%s; run \"occ help\" for the command list", message)
	}
	if target.Context() == nil {
		target.SetContext(command.Context())
	}
	target.InitDefaultHelpFlag()
	target.InitDefaultVersionFlag()
	return target.Help()
}

// helpWithOutputFormats makes help for a command with its own -o formats (see
// outputFormatsAnnotation) describe those formats instead of the global ones.
func helpWithOutputFormats(help func(*cobra.Command, []string)) func(*cobra.Command, []string) {
	return func(command *cobra.Command, args []string) {
		annotated, ok := command.Annotations[outputFormatsAnnotation]
		flag := command.Root().PersistentFlags().Lookup("output")
		if !ok || flag == nil {
			help(command, args)
			return
		}
		formats := strings.Split(annotated, ",")
		usage, defValue := flag.Usage, flag.DefValue
		flag.Usage = "Output format: " + strings.Join(formats, ", ")
		flag.DefValue = formats[0]
		defer func() { flag.Usage, flag.DefValue = usage, defValue }()
		help(command, args)
	}
}

func (app *application) validateOptions(command *cobra.Command) error {
	if err := app.validateLocalOptions(command); err != nil {
		return err
	}
	seconds, err := strconv.ParseUint(app.timeoutSeconds, 10, 64)
	if err != nil || seconds == 0 || seconds > uint64((1<<63-1)/int64(time.Second)) {
		return fmt.Errorf("OCC timeout must be a positive integer number of seconds")
	}
	app.parsedTimeout = time.Duration(seconds) * time.Second
	return nil
}

func (app *application) validateLocalOptions(command *cobra.Command) error {
	if err := refuseEmptyFlags(command); err != nil {
		return err
	}
	formats := []string{"table", "json", "yaml"}
	if annotated, ok := command.Annotations[outputFormatsAnnotation]; ok {
		formats = strings.Split(annotated, ",")
		if !command.Flags().Changed("output") {
			app.output = formats[0]
		}
	}
	if !slices.Contains(formats, app.output) {
		return fmt.Errorf(
			"invalid output format %q: expected %s",
			app.output,
			strings.Join(formats, ", "),
		)
	}
	return nil
}

// emptyFlagValues says what each listed flag must name. These flags read an
// empty value as omitted, so an explicit --flag= is refused before any work
// instead of silently taking the default or failing later with a misleading
// error. --ca-bundle= deliberately clears OCC_CA_BUNDLE, and --namespace=
// clears OCC_NAMESPACE (service-key create then issues an Installation-scoped
// key; Namespace commands refuse it), so neither is listed. The other string
// flags refuse an empty value themselves.
var emptyFlagValues = map[string]string{
	"facet":                               "a sandbox policy facet such as networking",
	"file":                                "a JSON document",
	"if-active-revision":                  "a revision ID",
	"key-output":                          "a key file path",
	"sandbox-network-policy-ceiling-file": "a Sandbox network policy ceiling file",
	"sandbox-network-policy-file":         "a Sandbox network policy file",
	"level":                               "error, warn, info or debug",
	"out":                                 "an output file path",
	"pod":                                 "a Pod",
	"revision":                            "a revision ID",
	"service-key-file":                    "a bootstrap or service-key response file",
	"service-principal":                   "a ServicePrincipal ID",
	"source":                              "gateway, agent or sandbox",
	"url":                                 "the OCC endpoint URL",
}

// refuseEmptyFlags refuses an explicitly empty value for a flag in
// emptyFlagValues, in flag-name order.
func refuseEmptyFlags(command *cobra.Command) error {
	for _, name := range slices.Sorted(maps.Keys(emptyFlagValues)) {
		flag := command.Flags().Lookup(name)
		if flag != nil && flag.Changed && flag.Value.String() == "" {
			return fmt.Errorf("--%s must name %s", name, emptyFlagValues[name])
		}
	}
	return nil
}

// Namespace and JSON errors must win over client configuration and key-file errors.
func (app *application) namespaceJSONClient(path string) (string, jsontext.Value, *occclient.Client, error) {
	namespace, err := app.requiredNamespace()
	if err != nil {
		return "", nil, nil, err
	}
	body, err := readJSON(path)
	if err != nil {
		return namespace, nil, nil, err
	}
	client, err := app.client()
	return namespace, body, client, err
}

// Invalid namespace input must win over client configuration and key-file errors.
func (app *application) namespaceClient() (string, *occclient.Client, error) {
	namespace, err := app.requiredNamespace()
	if err != nil {
		return "", nil, err
	}
	client, err := app.client()
	return namespace, client, err
}

func (app *application) client() (*occclient.Client, error) {
	if app.url == "" {
		return nil, fmt.Errorf("set OCC_URL or pass --url")
	}
	if app.serviceKeyFile == "" {
		return nil, fmt.Errorf("set OCC_SERVICE_KEY_FILE or pass --service-key-file")
	}
	return occclient.New(occclient.Config{
		URL:            app.url,
		ServiceKeyFile: app.serviceKeyFile,
		CABundle:       app.caBundle,
		Timeout:        app.parsedTimeout,
		Context:        app.ctx,
	})
}

func (app *application) requiredNamespace() (string, error) {
	if app.namespace == "" {
		// A Namespace-scoped key file records its one Namespace; offer it
		// without a request (finding D765).
		namespace := ""
		if app.serviceKeyFile != "" {
			namespace = occclient.ServiceKeyNamespace(app.serviceKeyFile)
		}
		if namespaceIDArg.check(namespace, "") == nil {
			return "", fmt.Errorf("set OCC_NAMESPACE or pass --namespace; this service key works only in Namespace %s, so pass --namespace %s", namespace, namespace)
		}
		return "", fmt.Errorf("set OCC_NAMESPACE or pass --namespace")
	}
	if err := namespaceIDArg.check(app.namespace, ""); err != nil {
		return "", fmt.Errorf("OCC_NAMESPACE or --namespace: %w", err)
	}
	return app.namespace, nil
}

func readJSON(path string) (jsontext.Value, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("failed to read JSON file %s: %w", path, err)
	}
	decoder := jsontext.NewDecoder(bytes.NewBuffer(contents))
	if _, err := decoder.ReadValue(); err != nil {
		// Decoder errors can contain input fragments and object names.
		var syntax *jsontext.SyntacticError
		if errors.As(err, &syntax) {
			switch syntax.Err {
			case jsontext.ErrDuplicateName:
				return nil, fmt.Errorf("invalid JSON file %s: duplicate object key at byte offset %d", path, syntax.ByteOffset)
			case io.ErrUnexpectedEOF:
				return nil, fmt.Errorf("invalid JSON file %s: incomplete JSON at byte offset %d", path, syntax.ByteOffset)
			}
		}
		return nil, fmt.Errorf("invalid JSON file %s", path)
	}
	if _, err := decoder.ReadToken(); err != io.EOF {
		return nil, fmt.Errorf("invalid JSON file %s", path)
	}
	return jsontext.Value(contents), nil
}
