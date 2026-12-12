package occcli

import (
	"github.com/openclaw/openclaw-enterprise/internal/occdev"
	"github.com/spf13/cobra"
)

func (app *application) versionCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: "Show the CLI version and release metadata embedded in this binary",
		Args:  cobra.NoArgs,
		// Offline inspection does not depend on OCC connection settings.
		PersistentPreRunE: func(cmd *cobra.Command, _ []string) error { return app.validateLocalOptions(cmd) },
		RunE: func(_ *cobra.Command, _ []string) error {
			info := map[string]any{
				"version": Version, "chartRepository": nil, "chartVersion": nil,
				"controllerImage": nil, "runtimeImage": nil,
			}
			if repo, version, ok := occdev.ReleaseChartRef(); ok {
				info["chartRepository"] = repo
				info["chartVersion"] = version
			}
			if controller, runtime, ok := occdev.ReleaseImages(); ok {
				info["controllerImage"] = controller
				info["runtimeImage"] = runtime
			}
			if app.output != "table" {
				return app.printStructured(info)
			}
			return printTable(app.out, []any{
				map[string]any{"field": "CLI version", "value": info["version"]},
				map[string]any{"field": "Chart repository", "value": info["chartRepository"]},
				map[string]any{"field": "Chart version", "value": info["chartVersion"]},
				map[string]any{"field": "Controller image", "value": info["controllerImage"]},
				map[string]any{"field": "Runtime image", "value": info["runtimeImage"]},
			}, []column{{title: "FIELD", key: "field"}, {title: "VALUE", key: "value"}})
		},
	}
}
