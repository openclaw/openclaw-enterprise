package occdev

import (
	"context"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
)

// prepareComposePrivateFiles keeps mounted credentials private when the host UID
// differs from the non-root users in the selected control-plane images.
func (r *runner) prepareComposePrivateFiles(ctx context.Context, state *developmentState, gatewayRouting bool) error {
	// Create without starting the readers, and inspect their actual images and
	// Compose user overrides rather than assuming the image's default UID.
	readers := []string{"controller", "worker-kubernetes"}
	// Startup uses --no-build after ownership preparation, including for the browser endpoint.
	if state.BrowserPort != 0 {
		readers = append(readers, "browser-proxy")
	}
	if err := r.compose(ctx, state, append([]string{"build"}, readers...)...); err != nil {
		return err
	}
	args := append([]string{"up", "--no-start", "--no-build", "--no-deps"}, readers...)
	if err := r.compose(ctx, state, args...); err != nil {
		return err
	}
	var owner [2]int
	var readerImage string
	for index, service := range readers {
		if !gatewayRouting && service != "browser-proxy" {
			continue
		}
		id, err := r.composeServiceID(ctx, state, service)
		if err != nil {
			return err
		}
		if len(strings.Fields(string(id))) != 1 {
			return fmt.Errorf("expected one %s container for routing file ownership", service)
		}
		image, current, err := r.inspectContainerReader(ctx, service, string(id), "routing file")
		if err != nil {
			return err
		}
		if index == 0 {
			owner, readerImage = current, image
		} else if service == "worker-kubernetes" && current != owner {
			return fmt.Errorf("controller and worker-kubernetes must share a routing file owner")
		}
		if service == "browser-proxy" {
			if err := r.assignComposeFileOwner(ctx, state, image, current, []string{"browser-tls.crt", "browser-tls.key"}); err != nil {
				return err
			}
		}
	}
	if gatewayRouting {
		return r.assignComposeFileOwner(ctx, state, readerImage, owner, []string{"gateway-api-key", "gateway-ca.crt"})
	}
	return nil
}

func (r *runner) assignComposeFileOwner(ctx context.Context, state *developmentState, image string, owner [2]int, files []string) error {
	args := []string{"run", "--rm", "--network", "none", "--read-only", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges"}
	for _, name := range files {
		// Relabel only these files for sharing with their eventual readers.
		args = append(args, "--volume", filepath.Join(state.directory, name)+":/routing/"+name+":rw,z")
	}
	args = append(args, "--entrypoint", "node", image, "-e",
		`const fs=require('fs'); for (const name of process.argv.slice(3)) { const path='/routing/'+name; const stat=fs.lstatSync(path); if (!stat.isFile() || (stat.mode&0o777)!==0o600) throw new Error('Mounted credentials must be private regular files'); fs.chownSync(path, Number(process.argv[1]), Number(process.argv[2])); }`,
		strconv.Itoa(owner[0]), strconv.Itoa(owner[1]))
	args = append(args, files...)
	return r.run(ctx, r.engine, args...)
}
