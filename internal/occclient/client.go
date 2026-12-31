package occclient

import (
	"compress/flate"
	"compress/gzip"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var uuidV4 = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// IsTypedID reports whether value has the expected OCC prefix followed by a
// lowercase version 4 UUID.
func IsTypedID(value, prefix string) bool {
	suffix, ok := strings.CutPrefix(value, prefix)
	return ok && uuidV4.MatchString(suffix)
}

// RuntimeLogPage is one page of sanitized runtime log records. Records keep the
// server's JSON so callers can re-emit them unchanged.
type RuntimeLogPage struct {
	RevisionID string           `json:"revisionId"`
	Source     string           `json:"source"`
	Stream     jsontext.Value   `json:"stream"`
	ObservedAt string           `json:"observedAt"`
	Records    []jsontext.Value `json:"records"`
	Withheld   int              `json:"withheld"`
	Truncated  bool             `json:"truncated"`
	Cursor     *string          `json:"cursor"`
}

// GetInstallation fetches the singleton Installation.
func (client *Client) GetInstallation() (any, error) {
	return client.get("installation")
}

// GetInstallationDeploymentInventory fetches the complete authorized Agent deployment inventory.
func (client *Client) GetInstallationDeploymentInventory() (any, error) {
	return client.get("installation", "deployment-inventory")
}

// CreateNamespace creates a Namespace.
func (client *Client) CreateNamespace(name, existingNamespace string) (any, error) {
	body := map[string]any{"name": name}
	if existingNamespace != "" {
		body["existingNamespace"] = existingNamespace
	}
	return client.postCreation([]string{"namespaces"}, body, http.StatusCreated, func(data any) error {
		ns, _ := data.(map[string]any)
		id, _ := ns["id"].(string)
		placement, adopted := ns["existingNamespace"]
		if !IsTypedID(id, "ns_") || ns["name"] != name || adopted != (existingNamespace != "") || (adopted && placement != existingNamespace) {
			return errors.New("OCC returned an invalid Namespace receipt")
		}
		return nil
	})
}

// ListNamespaces lists Namespaces visible to the caller.
func (client *Client) ListNamespaces() (any, error) {
	return client.get("namespaces")
}

// GetNamespace fetches a Namespace.
func (client *Client) GetNamespace(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID)
}

// DeleteNamespace begins deletion of an empty Namespace.
func (client *Client) DeleteNamespace(namespaceID string) (any, error) {
	return client.send(http.MethodDelete, []string{"namespaces", namespaceID}, nil)
}

// ListIAMRoles lists Namespace IAM Roles.
func (client *Client) ListIAMRoles(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "roles")
}

// CreateIAMRole creates an immutable Namespace IAM Role.
func (client *Client) CreateIAMRole(namespaceID string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPost, []string{"namespaces", namespaceID, "iam", "roles"}, body)
}

// GetIAMRole fetches a Namespace IAM Role.
func (client *Client) GetIAMRole(namespaceID, roleID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "roles", roleID)
}

// DeleteIAMRole deletes an unreferenced Namespace IAM Role.
func (client *Client) DeleteIAMRole(namespaceID, roleID string) error {
	return client.sendEmpty(http.MethodDelete, []string{"namespaces", namespaceID, "iam", "roles", roleID})
}

// ListIAMAccessBindings lists Namespace IAM AccessBindings.
func (client *Client) ListIAMAccessBindings(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "access-bindings")
}

// CreateIAMAccessBinding creates an immutable Namespace IAM AccessBinding.
func (client *Client) CreateIAMAccessBinding(namespaceID string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPost, []string{"namespaces", namespaceID, "iam", "access-bindings"}, body)
}

// GetIAMAccessBinding fetches a Namespace IAM AccessBinding.
func (client *Client) GetIAMAccessBinding(namespaceID, bindingID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "access-bindings", bindingID)
}

// DeleteIAMAccessBinding deletes one exact Namespace IAM AccessBinding.
func (client *Client) DeleteIAMAccessBinding(namespaceID, bindingID string) error {
	return client.sendEmpty(
		http.MethodDelete,
		[]string{"namespaces", namespaceID, "iam", "access-bindings", bindingID},
	)
}

// CreateIAMServicePrincipal creates a Namespace ServicePrincipal that holds no grant.
func (client *Client) CreateIAMServicePrincipal(namespaceID string) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "iam", "service-principals"},
		map[string]any{},
	)
}

// ListIAMServicePrincipals lists a Namespace's non-Agent ServicePrincipals.
func (client *Client) ListIAMServicePrincipals(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "service-principals")
}

// GetIAMServicePrincipal fetches a Namespace ServicePrincipal.
func (client *Client) GetIAMServicePrincipal(namespaceID, servicePrincipalID string) (any, error) {
	return client.get("namespaces", namespaceID, "iam", "service-principals", servicePrincipalID)
}

// CreateServiceKey issues a key for an existing non-Agent ServicePrincipal. The
// response holds the plaintext key, which the server returns only once.
func (client *Client) CreateServiceKey(body map[string]any) (any, error) {
	return client.send(http.MethodPost, []string{"api", "auth", "service-keys"}, body)
}

// RevokeServiceKey deletes a service key so it can no longer authenticate.
func (client *Client) RevokeServiceKey(keyID string) (any, error) {
	return client.send(http.MethodDelete, []string{"api", "auth", "service-keys", keyID}, nil)
}

// CreateConfiguration creates a Configuration in a Namespace.
func (client *Client) CreateConfiguration(namespaceID string, body jsontext.Value) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "configurations"},
		body,
	)
}

// GetConfiguration fetches a Configuration.
func (client *Client) GetConfiguration(namespaceID, configurationID string) (any, error) {
	return client.get("namespaces", namespaceID, "configurations", configurationID)
}

// UpdateConfiguration updates a Configuration from a JSON document.
func (client *Client) UpdateConfiguration(
	namespaceID string,
	configurationID string,
	body jsontext.Value,
) (any, error) {
	return client.send(
		http.MethodPatch,
		[]string{"namespaces", namespaceID, "configurations", configurationID},
		body,
	)
}

// DeleteConfiguration deletes an unreferenced Configuration.
func (client *Client) DeleteConfiguration(namespaceID, configurationID string) error {
	return client.sendEmpty(
		http.MethodDelete,
		[]string{"namespaces", namespaceID, "configurations", configurationID},
	)
}

// ListServiceAccounts lists the ServiceAccounts in a Namespace that the caller can read.
func (client *Client) ListServiceAccounts(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "service-accounts")
}

// DeleteServiceAccount deletes an unreferenced ServiceAccount. It returns nil after a
// complete deletion. With force, an account whose issued access token no ChatGPT Backend can
// revoke is deleted anyway, and the returned data reports the unrevoked token.
func (client *Client) DeleteServiceAccount(namespaceID, serviceAccountID string, force bool) (any, error) {
	segments := []string{"namespaces", namespaceID, "service-accounts", serviceAccountID}
	if !force {
		return nil, client.sendEmpty(http.MethodDelete, segments)
	}
	status, header, responseBody, err := client.executeQuery(
		http.MethodDelete,
		segments,
		url.Values{"force": {"true"}},
		nil,
	)
	if err != nil {
		return nil, err
	}
	switch status {
	case http.StatusNoContent:
		if len(responseBody) != 0 {
			return nil, fmt.Errorf("OCC returned an invalid empty response (HTTP %d)", status)
		}
		return nil, nil
	case http.StatusOK:
		return decodeResponseData(status, responseBody)
	default:
		if status >= http.StatusOK && status < http.StatusMultipleChoices {
			return nil, fmt.Errorf("OCC returned an unexpected response (HTTP %d)", status)
		}
		return nil, client.apiError(status, header, responseBody)
	}
}

// ListPresets lists the Presets in a Namespace that the caller can read.
func (client *Client) ListPresets(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "presets")
}

// GetPreset fetches a Preset with its template.
func (client *Client) GetPreset(namespaceID, presetID string) (any, error) {
	return client.get("namespaces", namespaceID, "presets", presetID)
}

// DeletePreset deletes a Preset and its exact-resource AccessBindings.
func (client *Client) DeletePreset(namespaceID, presetID string) error {
	return client.sendEmpty(http.MethodDelete, []string{"namespaces", namespaceID, "presets", presetID})
}

// CreateCredentialSource registers a static credential with the selected TokenService.
func (client *Client) CreateCredentialSource(namespaceID string, body jsontext.Value) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "credential-sources"},
		body,
	)
}

// ListCredentialSources lists readable credential Source metadata.
func (client *Client) ListCredentialSources(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "credential-sources")
}

// GetCredentialSource fetches one readable credential Source.
func (client *Client) GetCredentialSource(namespaceID, sourceID string) (any, error) {
	return client.get("namespaces", namespaceID, "credential-sources", sourceID)
}

// UpdateCredentialSource updates a static Source through its selected TokenService.
func (client *Client) UpdateCredentialSource(
	namespaceID string,
	sourceID string,
	body jsontext.Value,
) (any, error) {
	return client.send(
		http.MethodPatch,
		[]string{"namespaces", namespaceID, "credential-sources", sourceID},
		body,
	)
}

// RotateCredentialSource asks TokenService to renew an OAuth or GitHub App Source.
func (client *Client) RotateCredentialSource(namespaceID, sourceID string) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "credential-sources", sourceID, "rotate"},
		nil,
	)
}

// WithdrawAgentCredentialSource revokes a credential source from an Agent's active revision.
func (client *Client) WithdrawAgentCredentialSource(namespaceID, agentID, sourceID string) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "agents", agentID, "credential-sources", sourceID, "withdraw"},
		nil,
	)
}

// GetAgentCredentialWithdrawal reads a withdrawal of a credential source from an Agent.
func (client *Client) GetAgentCredentialWithdrawal(namespaceID, agentID, sourceID string) (any, error) {
	return client.get(
		"namespaces", namespaceID, "agents", agentID, "credential-sources", sourceID, "withdrawal",
	)
}

// DeleteCredentialSource retires a credential Source and its usable credential.
func (client *Client) DeleteCredentialSource(namespaceID, sourceID string) error {
	return client.sendEmpty(
		http.MethodDelete,
		[]string{"namespaces", namespaceID, "credential-sources", sourceID},
	)
}

// CreateAgent creates an Agent in a Namespace.
func (client *Client) CreateAgent(namespaceID string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPost, []string{"namespaces", namespaceID, "agents"}, body)
}

// ListAgents lists Agents in a Namespace.
func (client *Client) ListAgents(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents")
}

// ListRepositoryOptions lists repositories admitted for Agent creation.
func (client *Client) ListRepositoryOptions(namespaceID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", "repository-options")
}

// GetAgent fetches an Agent.
func (client *Client) GetAgent(namespaceID, agentID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID)
}

// GetAgentCallerPermissions reads the caller's advisory permission summary for
// one Agent (update, deploy, operate, delete). It does not authorize a later
// request; the CLI uses it only to choose advice.
func (client *Client) GetAgentCallerPermissions(namespaceID, agentID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "permissions")
}

// UpdateAgent updates an Agent from a JSON document.
func (client *Client) UpdateAgent(namespaceID, agentID string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPatch, []string{"namespaces", namespaceID, "agents", agentID}, body)
}

// GetAgentHarnessStatus reads the Sandbox record of a running Agent's active dedicated Harness.
func (client *Client) GetAgentHarnessStatus(namespaceID, agentID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "harness-status")
}

// GetAgentRuntimeCredentials fetches runtime credential metadata for an Agent.
func (client *Client) GetAgentRuntimeCredentials(namespaceID, agentID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "runtime-credentials")
}

// ProvisionAgentRuntimeCredentials provisions initial runtime credentials for an Agent.
func (client *Client) ProvisionAgentRuntimeCredentials(namespaceID, agentID string) (any, error) {
	return client.send(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "agents", agentID, "runtime-credentials"},
		map[string]any{},
	)
}

// ErrInvalidDeploymentResponse means OCC reported success but did not identify
// a revision of the requested Agent. The deployment may still have committed.
var ErrInvalidDeploymentResponse = errors.New("OCC returned an invalid deployment response")

// UnconfirmedMutationError retains the response when OCC may have created a
// Namespace or Agent revision. A server delay alone cannot make a retry safe.
type UnconfirmedMutationError struct {
	// RequestID is an optional audit lookup hint for ordinary deployments.
	RequestID  string
	response   *APIError
	readErr    error
	receiptErr error
	creation   bool
}

func uncertainMutationResponse(status int, readErr error) bool {
	return status == http.StatusRequestTimeout || status/100 == 5 || (status/100 == 2 && readErr != nil)
}

func (client *Client) postCreation(segments []string, body any, expectedStatus int, validate func(any) error) (any, error) {
	status, header, responseBody, err := client.execute(http.MethodPost, segments, body)
	// A proxy can forward the POST and send the status and delay before the body read fails.
	if uncertainMutationResponse(status, err) {
		return nil, &UnconfirmedMutationError{response: client.apiError(status, header, responseBody), readErr: err, creation: true}
	}
	if err != nil || status/100 != 2 {
		return client.handleResponse(status, header, responseBody, err)
	}
	// A complete HTTP body can still lack a usable receipt. Do not interpret
	// malformed success data as an API error or print it in the diagnostic.
	data, err := decodeResponseData(status, responseBody)
	if err != nil || status != expectedStatus {
		err = errors.New("OCC returned an invalid response")
	} else {
		err = validate(data)
	}
	if err != nil {
		return nil, &UnconfirmedMutationError{response: client.responseError(status, header, errorMessage{}, nil), receiptErr: err}
	}
	return data, nil
}

func (client *Client) unconfirmedDeploy(status int, header http.Header, body []byte, readErr error) *UnconfirmedMutationError {
	// A lost commit acknowledgment can produce this ordinary OCC error. Keep
	// the usual diagnostic even when the response is unsuitable for lookup.
	// The controller caps the message at 256 characters. Two KiB leaves room
	// for UTF-8 and the envelope, and bounds the extra work on malformed input.
	ids, types := header.Values("X-Request-ID"), header.Values("Content-Type")
	if readErr == nil && status == http.StatusServiceUnavailable && len(body) <= 2048 &&
		len(ids) == 1 && IsTypedID(ids[0], "req_") &&
		len(types) == 1 && types[0] == "application/json; charset=utf-8" {
		var reply struct {
			Error errorMessage `json:"error"`
			Meta  struct {
				RequestID string `json:"requestId"`
			} `json:"meta"`
		}
		if json.Unmarshal(body, &reply, json.RejectUnknownMembers(true)) == nil {
			err := &UnconfirmedMutationError{response: client.responseError(status, header, reply.Error, nil)}
			if reply.Meta.RequestID == ids[0] && reply.Error.deploymentLookupEligible() {
				err.RequestID = ids[0]
			}
			return err
		}
	}
	return &UnconfirmedMutationError{response: client.apiError(status, header, body), readErr: readErr}
}

func (err *UnconfirmedMutationError) Unwrap() []error {
	if err.receiptErr != nil {
		return []error{err.response, err.receiptErr}
	}
	if err.readErr != nil {
		return []error{err.response, err.readErr}
	}
	return []error{err.response}
}

// Only render known causes. Wrapped errors can include server-provided text.
func creationReadDetail(err error) string {
	var corrupt flate.CorruptInputError
	var networkError net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return ": context deadline exceeded"
	case errors.Is(err, context.Canceled):
		return ": context canceled"
	case errors.Is(err, io.ErrUnexpectedEOF):
		return ": unexpected EOF"
	case errors.Is(err, gzip.ErrHeader):
		return ": gzip: invalid header"
	case errors.Is(err, gzip.ErrChecksum):
		return ": gzip: invalid checksum"
	case errors.As(err, &corrupt):
		return ": corrupt compressed data"
	case errors.As(err, &networkError) && networkError.Timeout():
		return ": read timed out"
	default:
		return ""
	}
}

func (err *UnconfirmedMutationError) Error() string {
	var message string
	if err.receiptErr != nil {
		message = fmt.Sprintf("%s (HTTP %d)", err.receiptErr, err.response.Status)
	} else if err.readErr != nil && !err.creation {
		message = fmt.Sprintf("Could not read the deployment response (HTTP %d).", err.response.Status)
	} else if err.readErr != nil {
		message = fmt.Sprintf("Could not read the OCC response (HTTP %d)%s.", err.response.Status, creationReadDetail(err.readErr))
	} else {
		display := *err.response
		display.RetryAfter = 0
		message = display.Error()
	}
	if delay := err.response.RetryAfter; delay > 0 {
		message += fmt.Sprintf("\nThe server reported a Retry-After delay of %ds.", delay/time.Second)
	}
	return message
}

// DeployAgent creates an immutable revision with this request's settings.
func (client *Client) DeployAgent(namespaceID, agentID string, overrides map[string]any, development bool) (any, error) {
	var body any
	if len(overrides) > 0 || development {
		settings := map[string]any{}
		if len(overrides) > 0 {
			settings["harnessOverrides"] = overrides
		}
		if development {
			settings["development"] = true
		}
		body = settings
	}
	status, header, responseBody, err := client.execute(
		http.MethodPost,
		[]string{"namespaces", namespaceID, "agents", agentID, "deploy"},
		body,
	)
	success := status >= http.StatusOK && status < http.StatusMultipleChoices
	if uncertainMutationResponse(status, err) {
		return nil, client.unconfirmedDeploy(status, header, responseBody, err)
	}
	if err != nil {
		return nil, err
	}
	if !success {
		return nil, client.apiError(status, header, responseBody)
	}
	data, err := decodeResponseData(status, responseBody)
	revision, _ := data.(map[string]any)
	id, _ := revision["id"].(string)
	if err != nil || !IsTypedID(id, "rev_") || revision["namespaceId"] != namespaceID || revision["agentId"] != agentID {
		return nil, fmt.Errorf("%w (HTTP %d)", ErrInvalidDeploymentResponse, status)
	}
	return revision, nil
}

// FirstDeploymentIntent identifies the reviewed saved Configuration and one caller intent.
// Key is nonsecret and must be reused unchanged for exact recovery.
type FirstDeploymentIntent struct {
	Development             *bool          `json:"development,omitempty"`
	HarnessOverrides        map[string]any `json:"harnessOverrides,omitempty"`
	Key                     string         `json:"key"`
	ExpectedConfigurationID string         `json:"expectedConfigurationId"`
	ExpectedGeneration      int64          `json:"expectedGeneration"`
}

var firstDeploymentKey = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$`)

// Validate checks each intent field before client construction or a request.
func (intent FirstDeploymentIntent) Validate() error {
	if !IsTypedID(intent.ExpectedConfigurationID, "cfg_") {
		return fmt.Errorf("--configuration must be an exact Configuration ID")
	}
	if intent.ExpectedGeneration < 1 || intent.ExpectedGeneration > 9007199254740991 {
		return fmt.Errorf("--generation must be a positive safe integer")
	}
	if !firstDeploymentKey.MatchString(intent.Key) {
		return fmt.Errorf("--key must start with an ASCII letter or digit and contain 1–128 ASCII letters, digits, or ._~-")
	}
	return nil
}

// DeployAgentFirst admits only the first deployment of the reviewed Configuration.
// It uses a distinct route, so older servers fail closed.
func (client *Client) DeployAgentFirst(namespaceID, agentID string, intent FirstDeploymentIntent) (any, error) {
	if err := intent.Validate(); err != nil {
		return nil, err
	}
	return client.postCreation([]string{"namespaces", namespaceID, "agents", agentID, "deploy-first"}, intent, http.StatusAccepted, func(receipt any) error {
		return validateFirstDeploymentReceipt(receipt, namespaceID, agentID, intent)
	})
}

// RecoverAgentFirstDeployment only reads the original admission. A nil result is
// not evidence that an in-flight request failed. It must never trigger a redeploy.
func (client *Client) RecoverAgentFirstDeployment(namespaceID, agentID string, intent FirstDeploymentIntent) (any, error) {
	if err := intent.Validate(); err != nil {
		return nil, err
	}
	query := url.Values{}
	if intent.Development != nil {
		query.Set("development", strconv.FormatBool(*intent.Development))
	}
	if intent.HarnessOverrides != nil {
		encoded, err := json.Marshal(intent.HarnessOverrides)
		if err != nil {
			return nil, err
		}
		query.Set("harnessOverrides", string(encoded))
	}
	status, headers, body, err := client.executeQuery(http.MethodGet, []string{"namespaces", namespaceID, "agents", agentID, "deploy-first", intent.Key, intent.ExpectedConfigurationID, strconv.FormatInt(intent.ExpectedGeneration, 10)}, query, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, client.apiError(status, headers, body)
	}
	receipt, err := decodeResponseData(status, body)
	if err != nil || receipt == nil {
		return nil, err
	}
	if err := validateFirstDeploymentReceipt(receipt, namespaceID, agentID, intent); err != nil {
		return nil, err
	}
	return receipt, nil
}

// Both admission and recovery must identify the exact requested intent before
// callers can treat the response as its receipt. Never echo an invalid payload.
func validateFirstDeploymentReceipt(value any, namespaceID, agentID string, intent FirstDeploymentIntent) error {
	receipt, ok := value.(map[string]any)
	if !ok || len(receipt) != 6 {
		return fmt.Errorf("OCC returned an invalid first-deployment receipt")
	}
	revision, _ := receipt["revisionId"].(string)
	namespace, _ := receipt["namespaceId"].(string)
	agent, _ := receipt["agentId"].(string)
	configuration, _ := receipt["configurationId"].(string)
	createdAt, _ := receipt["createdAt"].(string)
	const timestampLayout = "2006-01-02T15:04:05.000Z"
	created, timeErr := time.Parse(timestampLayout, createdAt)
	if !IsTypedID(revision, "rev_") || !IsTypedID(namespace, "ns_") ||
		!IsTypedID(agent, "agt_") || !IsTypedID(configuration, "cfg_") ||
		namespace != namespaceID || agent != agentID || configuration != intent.ExpectedConfigurationID ||
		receipt["configurationGeneration"] != float64(intent.ExpectedGeneration) ||
		timeErr != nil || created.Format(timestampLayout) != createdAt {
		return fmt.Errorf("OCC returned an invalid first-deployment receipt")
	}
	return nil
}

// AgentRevisionPage is one page of readable revision summaries, newest first.
// NextCursor is empty on the last page.
type AgentRevisionPage struct {
	Revisions  []any
	NextCursor string
}

// ListAgentRevisions reads one page of an Agent's readable revision summaries,
// newest first. A zero limit uses OCC's default; an empty cursor starts at the
// newest revision. Read an exact revision for its saved settings.
func (client *Client) ListAgentRevisions(namespaceID, agentID string, limit int, cursor string) (*AgentRevisionPage, error) {
	query := url.Values{}
	if limit > 0 {
		query.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		query.Set("cursor", cursor)
	}
	status, header, responseBody, err := client.executeQuery(
		http.MethodGet,
		[]string{"namespaces", namespaceID, "agents", agentID, "revisions"},
		query,
		nil,
	)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, client.apiError(status, header, responseBody)
	}
	var envelope struct {
		Data []any `json:"data"`
		Meta struct {
			NextCursor *string `json:"nextCursor"`
		} `json:"meta"`
	}
	if err := json.Unmarshal(responseBody, &envelope); err != nil || envelope.Data == nil {
		return nil, fmt.Errorf("OCC returned an invalid response (HTTP %d)", status)
	}
	page := &AgentRevisionPage{Revisions: envelope.Data}
	if envelope.Meta.NextCursor != nil {
		page.NextCursor = *envelope.Meta.NextCursor
	}
	return page, nil
}

// LatestAgentRevision returns the newest revision summary the caller can read,
// or nil when there is none. A cursor reflects a read check in its issuing request;
// a later page may be empty if access changes. The loop also supports older servers.
func (client *Client) LatestAgentRevision(namespaceID, agentID string) (any, error) {
	cursor := ""
	limit := 1
	for {
		page, err := client.ListAgentRevisions(namespaceID, agentID, limit, cursor)
		if err != nil {
			return nil, err
		}
		if len(page.Revisions) > 0 {
			return page.Revisions[0], nil
		}
		if page.NextCursor == "" || page.NextCursor == cursor {
			return nil, nil
		}
		cursor = page.NextCursor
		// Older servers may return empty pages across a gap in readable revisions.
		limit = 100
	}
}

// GetAgentRevision reads the immutable settings and number of an exact revision.
func (client *Client) GetAgentRevision(namespaceID, agentID, revisionID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "revisions", revisionID)
}

// GetAgentDeployment fetches durable deployment status for one Agent revision.
func (client *Client) GetAgentDeployment(namespaceID, agentID, deploymentID string) (any, error) {
	return client.get(
		"namespaces",
		namespaceID,
		"agents",
		agentID,
		"deployments",
		deploymentID,
	)
}

// GetAgentRuntime fetches Pod status, restarts, Events and log sources for one revision.
func (client *Client) GetAgentRuntime(namespaceID, agentID, deploymentID string) (any, error) {
	return client.get(
		"namespaces",
		namespaceID,
		"agents",
		agentID,
		"deployments",
		deploymentID,
		"runtime",
	)
}

// GetAgentRuntimeLogs fetches one bounded, redacted page of container output.
func (client *Client) GetAgentRuntimeLogs(
	namespaceID, agentID, deploymentID string,
	query url.Values,
) (*RuntimeLogPage, error) {
	status, header, responseBody, err := client.executeQuery(
		http.MethodGet,
		[]string{"namespaces", namespaceID, "agents", agentID, "deployments", deploymentID, "runtime", "logs"},
		query,
		nil,
	)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, client.apiError(status, header, responseBody)
	}
	var envelope responseEnvelope
	if err := json.Unmarshal(responseBody, &envelope); err != nil || len(envelope.Data) == 0 {
		return nil, fmt.Errorf("OCC returned an invalid response (HTTP %d)", status)
	}
	var page RuntimeLogPage
	if err := json.Unmarshal(envelope.Data, &page); err != nil {
		return nil, fmt.Errorf("OCC returned an invalid response (HTTP %d)", status)
	}
	return &page, nil
}

// StopAgent requests an asynchronous stop while retaining revision history and
// persistent state. A supplied expected revision constrains admission.
func (client *Client) StopAgent(namespaceID, agentID string, expectedActiveRevisionID string) (any, error) {
	segments := []string{"namespaces", namespaceID, "agents", agentID, "stop"}
	if expectedActiveRevisionID == "" {
		return client.send(http.MethodPost, segments, nil)
	}
	if !IsTypedID(expectedActiveRevisionID, "rev_") {
		return nil, fmt.Errorf("expected active revision must be an exact revision ID")
	}
	query := url.Values{"expectedActiveRevisionId": {expectedActiveRevisionID}}
	status, header, body, err := client.executeQuery(http.MethodPost, segments, query, nil)
	if err == nil && (status < http.StatusOK || status >= http.StatusMultipleChoices) {
		return nil, client.apiError(status, header, body)
	}
	if err == nil && status != http.StatusAccepted {
		err = fmt.Errorf("expected HTTP 202, received HTTP %d", status)
	}
	var data any
	if err == nil {
		data, err = decodeResponseData(status, body)
	}
	if err != nil {
		return nil, fmt.Errorf("%w; the stop outcome is unknown. Check the Agent's state before retrying", err)
	}
	return data, nil
}

// DeleteAgent begins asynchronous Agent deletion.
func (client *Client) DeleteAgent(namespaceID, agentID string) (any, error) {
	return client.send(
		http.MethodDelete,
		[]string{"namespaces", namespaceID, "agents", agentID},
		nil,
	)
}

// GetAgentSandboxPolicy reads desired policy and confirmed application evidence.
func (client *Client) GetAgentSandboxPolicy(namespaceID, agentID, facet string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "sandbox-policy", facet)
}

// UpdateAgentSandboxPolicy saves an expected-version replacement without applying it.
func (client *Client) UpdateAgentSandboxPolicy(namespaceID, agentID, facet string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPut, []string{"namespaces", namespaceID, "agents", agentID, "sandbox-policy", facet}, body)
}

// ApplyAgentSandboxPolicy requests live application; acknowledgement is not enforcement evidence.
func (client *Client) ApplyAgentSandboxPolicy(namespaceID, agentID, facet string, body jsontext.Value) (any, error) {
	return client.send(http.MethodPost, []string{"namespaces", namespaceID, "agents", agentID, "sandbox-policy", facet, "apply"}, body)
}

// TEMPORARY_API_WILL_BREAK_IN_FUTURE_SetAgentSandboxPolicyEditing changes future edit permission admission, preserving grants.
func (client *Client) TEMPORARY_API_WILL_BREAK_IN_FUTURE_SetAgentSandboxPolicyEditing(namespaceID, agentID, facet string, enabled bool) (any, error) {
	return client.send(http.MethodPatch, []string{"namespaces", namespaceID, "agents", agentID, "sandbox-policy", facet, "editing"}, map[string]any{"enabled": enabled})
}

// GetAgentSandboxRecommendations reads bounded provider suggestions, independently of logs.
func (client *Client) GetAgentSandboxRecommendations(namespaceID, agentID, facet, revisionID string) (any, error) {
	return client.get("namespaces", namespaceID, "agents", agentID, "revisions", revisionID, "sandbox-policy", facet, "recommendations")
}
