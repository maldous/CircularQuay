package source

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/jsondocument"
	"github.com/maldous/CircularQuay/internal/model"
	"github.com/maldous/CircularQuay/internal/platform"
)

// SOPSReader delegates cryptography to a protected upstream SOPS executable.
type SOPSReader struct{}

const (
	sopsInputTypeFlag    = "--input-type"
	sopsOutputTypeFlag   = "--output-type"
	sopsFilenameFlag     = "--filename-override"
	sopsJSONFilename     = "cq.sops.json"
	sopsJSONDocumentType = "json"
)

// Read resolves one string field, after inspecting online key metadata before a
// token is supplied. Transit sources cannot silently use an offline recipient.
func (SOPSReader) Read(ctx context.Context, config model.Source, binding model.Binding) (model.Value, error) {
	return readSOPSWithRunner(ctx, config, binding, runSOPS)
}

type sopsRunner func(context.Context, string, []string, []byte, string, string, []string) ([]byte, error)

func readSOPSWithRunner(ctx context.Context, config model.Source, binding model.Binding, run sopsRunner) (model.Value, error) {
	if ctx.Err() != nil {
		return model.Value{}, fault.New(fault.Denied, "provider_cancelled")
	}
	if err := validateVersionCapability(config, binding); err != nil {
		return model.Value{}, err
	}
	path := sopsPath(config, binding)
	data, err := platform.ReadProtected(path, false)
	if err != nil {
		return model.Value{}, err
	}
	transit := config.Identity == "transit" || config.TokenFile != ""
	if err := validateSOPSMetadata(data, config, transit); err != nil {
		return model.Value{}, err
	}
	version := sopsVersion(data)
	plaintext, err := run(ctx, config.SOPS, sopsDecryptArgs(), data, config.AgeIdentityFile, config.TokenFile, config.VaultAllowlist)
	if err != nil {
		return model.Value{}, err
	}
	values, err := decodeStrings(plaintext)
	if err != nil {
		return model.Value{}, err
	}
	field := selectedField(binding)
	value, ok := values[field]
	if !ok {
		return model.Value{}, fault.New(fault.Missing, "SOPS selected field")
	}
	return model.Value{Data: value, Version: version, AuditVerified: config.AuditVerified}, nil
}

func sopsPath(config model.Source, binding model.Binding) string {
	if config.Path != "" {
		return config.Path
	}
	return binding.Resource
}

func sopsVersion(data []byte) string {
	digest := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(digest[:])
}

func selectedField(binding model.Binding) string {
	if binding.Field != "" {
		return binding.Field
	}
	return binding.Name
}

// EncryptSnapshot writes a static value map using only the declared age recipients.
// Eligibility and generation completeness are enforced by the policy/resolver.
func EncryptSnapshot(ctx context.Context, config model.Snapshot, values map[string]string) error {
	return encryptSnapshotWithRunner(ctx, config, values, runSOPS)
}

func encryptSnapshotWithRunner(ctx context.Context, config model.Snapshot, values map[string]string, run sopsRunner) error {
	if ctx.Err() != nil {
		return fault.New(fault.Denied, "provider_cancelled")
	}
	if len(config.Recipients) == 0 {
		return fault.New(fault.Invalid, "snapshot recipients required")
	}
	for _, recipient := range config.Recipients {
		if !validSnapshotRecipient(recipient) {
			return fault.New(fault.Invalid, "snapshot age recipient")
		}
	}
	// The built-in map/string types cannot provide a custom marshaler, cycle
	// or unsupported JSON value. Semantic refusals (including nil, size, keys
	// and NUL) remain in decodeStrings before the runner or any write.
	plaintext, _ := json.Marshal(values)
	if _, err := decodeStrings(plaintext); err != nil {
		return err
	}
	args := append(sopsEncryptArgs(), "--age", strings.Join(config.Recipients, ","))
	encrypted, err := run(ctx, config.SOPS, args, plaintext, "", "", nil)
	if err != nil {
		return err
	}
	if err := validateSOPSMetadata(encrypted, model.Source{}, false); err != nil {
		return err
	}
	return platform.WriteProtected(config.Path, encrypted)
}

// DecryptSnapshot reads an age-only snapshot, with no implicit token/key discovery.
func DecryptSnapshot(ctx context.Context, config model.Snapshot) (map[string]string, error) {
	return decryptSnapshotWithRunner(ctx, config, runSOPS)
}

func decryptSnapshotWithRunner(ctx context.Context, config model.Snapshot, run sopsRunner) (map[string]string, error) {
	if ctx.Err() != nil {
		return nil, fault.New(fault.Denied, "provider_cancelled")
	}
	data, err := platform.ReadProtected(config.Path, true)
	if err != nil {
		return nil, err
	}
	if err := validateSOPSMetadata(data, model.Source{}, false); err != nil {
		return nil, err
	}
	plaintext, err := run(ctx, config.SOPS, sopsDecryptArgs(), data, config.IdentityFile, "", nil)
	if err != nil {
		return nil, err
	}
	return decodeStrings(plaintext)
}

func sopsDecryptArgs() []string {
	return []string{"decrypt", sopsInputTypeFlag, sopsJSONDocumentType, sopsOutputTypeFlag, sopsJSONDocumentType, sopsFilenameFlag, sopsJSONFilename}
}

func sopsEncryptArgs() []string {
	return []string{"encrypt", sopsInputTypeFlag, sopsJSONDocumentType, sopsOutputTypeFlag, sopsJSONDocumentType, sopsFilenameFlag, sopsJSONFilename}
}

func validSnapshotRecipient(recipient string) bool {
	return strings.HasPrefix(recipient, "age1") && !strings.ContainsAny(recipient, ",\n\r\x00 ")
}

func allowedSOPSInvocation(args []string, credentials sopsCredentials) bool {
	if slices.Equal(args, sopsDecryptArgs()) {
		return true
	}
	encrypt := sopsEncryptArgs()
	if len(args) != len(encrypt)+2 || !slices.Equal(args[:len(encrypt)], encrypt) || args[len(encrypt)] != "--age" {
		return false
	}
	if credentials.ageFile != "" || credentials.tokenFile != "" || len(credentials.allowlist) != 0 {
		return false
	}
	for _, recipient := range strings.Split(args[len(encrypt)+1], ",") {
		if !validSnapshotRecipient(recipient) {
			return false
		}
	}
	return true
}

type sopsMetadata struct {
	Age    []json.RawMessage `json:"age"`
	PGP    []json.RawMessage `json:"pgp"`
	KMS    []json.RawMessage `json:"kms"`
	GCP    []json.RawMessage `json:"gcp_kms"`
	Azure  []json.RawMessage `json:"azure_kv"`
	Huawei []json.RawMessage `json:"huawei_kms"`
	Groups []json.RawMessage `json:"key_groups"`
	Vault  []struct {
		Address string `json:"vault_address"`
		Engine  string `json:"engine_path"`
		Key     string `json:"key_name"`
	} `json:"hc_vault"`
	MAC string `json:"mac"`
}

func validateSOPSMetadata(data []byte, config model.Source, transit bool) error {
	// SOPS owns the document schema, but ambiguous JSON must not select which
	// recipient policy is inspected before any helper or identity access.
	var document map[string]json.RawMessage
	if err := jsondocument.Decode(data, &document); err != nil {
		return fault.New(fault.Invalid, "SOPS metadata required")
	}
	var m sopsMetadata
	if err := json.Unmarshal(document["sops"], &m); err != nil || m.MAC == "" {
		return fault.New(fault.Invalid, "SOPS metadata required")
	}
	if hasUnsupportedSOPSRecipients(m) {
		return fault.New(fault.Unsupported, "SOPS recipient backend")
	}
	if !transit {
		return validateAgeOnlySOPSRecipients(m)
	}
	return validateTransitSOPSRecipients(m, config)
}

func hasUnsupportedSOPSRecipients(metadata sopsMetadata) bool {
	return len(metadata.Groups)+len(metadata.PGP)+len(metadata.KMS)+len(metadata.GCP)+len(metadata.Azure)+len(metadata.Huawei) != 0
}

func validateAgeOnlySOPSRecipients(metadata sopsMetadata) error {
	if len(metadata.Vault) != 0 || len(metadata.Age) == 0 {
		return fault.New(fault.Trust, "age-only recipient policy")
	}
	return nil
}

func validateTransitSOPSRecipients(metadata sopsMetadata, config model.Source) error {
	if len(metadata.Age) != 0 || len(metadata.Vault) == 0 || len(config.VaultAllowlist) == 0 || len(config.VaultKeys) == 0 {
		return fault.New(fault.Trust, "Transit-only recipient policy")
	}
	for _, key := range metadata.Vault {
		if !approvedVaultAddress(key.Address, config.VaultAllowlist) || !contains(config.VaultKeys, key.Engine+"/"+key.Key) {
			return fault.New(fault.Trust, "unapproved Transit recipient")
		}
	}
	return nil
}

func approvedVaultAddress(address string, allowlist []string) bool {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	for _, allowed := range allowlist {
		if strings.TrimSuffix(address, "/") == strings.TrimSuffix(allowed, "/") {
			return true
		}
	}
	return false
}

func contains(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}

func decodeStrings(data []byte) (map[string]string, error) {
	var values map[string]string
	// Decrypted output is still untrusted input. Do not let duplicate names
	// replace a snapshot envelope or coerce null/invalid UTF-8 into strings.
	if len(data) > platform.MaxDocumentSize || jsondocument.Decode(data, &values) != nil || values == nil {
		return nil, fault.New(fault.Invalid, "string document required")
	}
	for key, value := range values {
		if key == "" || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(value, '\x00') {
			return nil, fault.New(fault.Invalid, "invalid snapshot string")
		}
	}
	return values, nil
}

type cappedBuffer struct {
	buffer   bytes.Buffer
	overflow bool
}

func (b *cappedBuffer) Write(data []byte) (int, error) {
	if b.buffer.Len()+len(data) > platform.MaxDocumentSize {
		b.overflow = true
		return len(data), nil
	}
	return b.buffer.Write(data)
}

func (b *cappedBuffer) Bytes() []byte { return b.buffer.Bytes() }

type sopsExecution struct {
	validate    func(string) error
	makeHome    func(string, string) (string, error)
	removeHome  func(string) error
	environment func(string, string, string, []string) ([]string, error)
	run         func(context.Context, sopsCommand) error
}

type sopsCommand struct {
	executable  string
	arguments   []string
	environment []string
	home        string
	input       []byte
	output      io.Writer
}

type sopsCredentials struct {
	ageFile   string
	tokenFile string
	allowlist []string
}

func runSOPS(ctx context.Context, executable string, args []string, input []byte, ageFile, tokenFile string, allowlist []string) ([]byte, error) {
	operations := sopsExecution{validate: platform.ValidateExecutable, makeHome: os.MkdirTemp, removeHome: os.RemoveAll, environment: sopsEnvironment, run: executeSOPSCommand}
	credentials := sopsCredentials{ageFile: ageFile, tokenFile: tokenFile, allowlist: allowlist}
	return runSOPSWithOperations(ctx, executable, args, input, credentials, operations)
}

func runSOPSWithOperations(ctx context.Context, executable string, args []string, input []byte, credentials sopsCredentials, operations sopsExecution) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, fault.New(fault.Denied, "provider_cancelled")
	}
	if err := validateSOPSInvocation(executable, args, input, credentials, operations.validate); err != nil {
		return nil, err
	}
	home, err := operations.makeHome("", "cq-sops-*")
	if err != nil {
		return nil, fault.New(fault.Apply, "isolate SOPS identity discovery")
	}
	defer operations.removeHome(home)
	if ctx.Err() != nil {
		return nil, fault.New(fault.Denied, "provider_cancelled")
	}
	env, err := operations.environment(home, credentials.ageFile, credentials.tokenFile, credentials.allowlist)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var output cappedBuffer
	command := sopsCommand{executable: executable, arguments: args, environment: env, home: home, input: input, output: &output}
	if ctx.Err() != nil {
		return nil, fault.New(fault.Denied, "provider_cancelled")
	}
	if err := operations.run(ctx, command); err != nil || ctx.Err() != nil {
		return nil, fault.New(fault.Denied, "SOPS operation failed")
	}
	if output.overflow {
		return nil, fault.New(fault.Invalid, "SOPS output limit")
	}
	return output.Bytes(), nil
}

func validateSOPSInvocation(executable string, args []string, input []byte, credentials sopsCredentials, validate func(string) error) error {
	if !filepath.IsAbs(executable) {
		return fault.New(fault.Unsupported, "absolute SOPS executable required")
	}
	info, err := os.Stat(executable)
	if err != nil || !info.Mode().IsRegular() {
		return fault.New(fault.Unsupported, "SOPS executable unavailable")
	}
	if len(input) > platform.MaxDocumentSize || !allowedSOPSInvocation(args, credentials) {
		return fault.New(fault.Invalid, "SOPS invocation")
	}
	return validate(executable)
}

func executeSOPSCommand(ctx context.Context, command sopsCommand) error {
	return platform.RunVerifiedTool(ctx, platform.ToolInvocation{
		Path: command.executable, Args: command.arguments, Dir: command.home,
		Env: command.environment, Stdin: bytes.NewReader(command.input),
		Stdout: command.output, Stderr: io.Discard, WaitDelay: providerPipeDrainLimit,
	})
}

func sopsEnvironment(home, ageFile, tokenFile string, allowlist []string) ([]string, error) {
	return sopsEnvironmentWithLookup(home, ageFile, tokenFile, allowlist, os.Getenv)
}

func sopsEnvironmentWithLookup(home, ageFile, tokenFile string, allowlist []string, lookup func(string) string) ([]string, error) {
	env := []string{"HOME=" + home, "USERPROFILE=" + home, "SOPS_HC_VAULT_ALLOWLIST=none"}
	for _, key := range []string{"SystemRoot", "WINDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"} {
		if value := lookup(key); value != "" {
			env = append(env, key+"="+value)
		}
	}
	if ageFile != "" {
		if _, err := platform.ReadProtected(ageFile, true); err != nil {
			return nil, err
		}
		env = append(env, "SOPS_AGE_KEY_FILE="+ageFile)
	}
	if tokenFile != "" {
		token, err := transitToken(tokenFile, allowlist)
		if err != nil {
			return nil, err
		}
		env[2] = "SOPS_HC_VAULT_ALLOWLIST=" + strings.Join(allowlist, ",")
		env = append(env, "VAULT_TOKEN="+token)
	}
	return env, nil
}

func transitToken(tokenFile string, allowlist []string) (string, error) {
	if len(allowlist) == 0 {
		return "", fault.New(fault.Trust, "Transit endpoint required")
	}
	for _, endpoint := range allowlist {
		if !approvedVaultAddress(endpoint, []string{endpoint}) {
			return "", fault.New(fault.Trust, "invalid Transit endpoint")
		}
	}
	data, err := platform.ReadProtected(tokenFile, true)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(data))
	if token == "" || strings.ContainsAny(token, "\r\n\x00") {
		return "", fault.New(fault.Invalid, "invalid Transit token file")
	}
	return token, nil
}
