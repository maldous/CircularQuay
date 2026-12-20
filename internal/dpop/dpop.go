// Package dpop verifies the restricted RFC 9449 sender-constraint profile used
// by CircularQuay MCP resources. It never issues access tokens or holds a
// client private key.
package dpop

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"github.com/golang-jwt/jwt/v5"
	"github.com/maldous/CircularQuay/internal/jsondocument"
)

const (
	maxProofBytes = 16 << 10
	maxJTIBytes   = 512
)

var (
	ErrInvalid = errors.New("invalid DPoP proof")
	ErrNonce   = errors.New("DPoP nonce required")
)

// Config is a validated non-secret resource-server policy.
type Config struct {
	Resource string
	MaxAge   time.Duration
	Skew     time.Duration
}

// NonceError tells the HTTP boundary to issue the RFC 9449 challenge. Its value
// is opaque and must not be logged.
type NonceError struct{ Value string }

func (e *NonceError) Error() string { return ErrNonce.Error() }
func (e *NonceError) Unwrap() error { return ErrNonce }

// Store persists replay and nonce decisions. Implementations must make Consume
// atomic across every process that can accept this resource.
type Store interface {
	Challenge(context.Context, string, time.Time) (string, error)
	Consume(context.Context, string, string, string, time.Time) (string, error)
}

// Verifier validates a proof against an already verified access token.
type Verifier struct {
	Config Config
	Store  Store
	Now    func() time.Time
}

// Verify checks the presented DPoP proof and atomically consumes its nonce and
// proof identifier. It returns the next nonce for the response.
func (v Verifier) Verify(ctx context.Context, request *http.Request, token, authorityFingerprint, tokenJKT string, tokenExpiry time.Time) (string, error) {
	if request == nil || v.Store == nil || !validConfig(v.Config) || !validJKT(tokenJKT) || authorityFingerprint == "" || tokenExpiry.IsZero() || !v.clock().Before(tokenExpiry) {
		return "", ErrInvalid
	}
	now := v.clock()
	proof, err := parseProof(request.Header.Values("DPoP"))
	if err != nil || !proof.valid(v.Config, request.Method, token, tokenJKT, now) {
		return "", ErrInvalid
	}
	binding := digest(authorityFingerprint, tokenJKT, v.Config.Resource)
	expires := time.Unix(proof.IssuedAt, 0).Add(v.Config.MaxAge + v.Config.Skew)
	if tokenExpiry.Before(expires) {
		expires = tokenExpiry
	}
	if proof.Nonce == "" {
		nonce, issueErr := v.Store.Challenge(ctx, binding, expires)
		if issueErr != nil {
			return "", ErrInvalid
		}
		return "", &NonceError{Value: nonce}
	}
	next, err := v.Store.Consume(ctx, binding, proof.Nonce, digest(binding, proof.ID), expires)
	if err != nil {
		return "", ErrInvalid
	}
	return next, nil
}

func (v Verifier) clock() time.Time {
	if v.Now != nil {
		return v.Now()
	}
	return time.Now()
}

func validConfig(c Config) bool {
	u, err := url.Parse(c.Resource)
	return err == nil && u.String() == c.Resource && u.Scheme != "" && u.Host != "" && u.RawQuery == "" && u.Fragment == "" && c.MaxAge >= time.Second && c.MaxAge <= 5*time.Minute && c.Skew >= 0 && c.Skew <= 30*time.Second && c.Skew <= c.MaxAge
}

type proof struct {
	ID        string `json:"jti"`
	Method    string `json:"htm"`
	URI       string `json:"htu"`
	IssuedAt  int64  `json:"iat"`
	TokenHash string `json:"ath"`
	Nonce     string `json:"nonce,omitempty"`
	alg       string
	key       crypto.PublicKey
	jkt       string
	signed    string
	signature string
}

type proofHeader struct {
	Type      string          `json:"typ"`
	Algorithm string          `json:"alg"`
	JWK       json.RawMessage `json:"jwk"`
}

func parseProof(values []string) (proof, error) {
	if len(values) != 1 || len(values[0]) == 0 || len(values[0]) > maxProofBytes {
		return proof{}, ErrInvalid
	}
	parts := strings.Split(values[0], ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return proof{}, ErrInvalid
	}
	headerData, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return proof{}, ErrInvalid
	}
	var headerFields map[string]json.RawMessage
	var header proofHeader
	if jsondocument.Decode(headerData, &headerFields) != nil || json.Unmarshal(headerData, &header) != nil || header.Type != "dpop+jwt" || (header.Algorithm != "ES256" && header.Algorithm != "RS256") {
		return proof{}, ErrInvalid
	}
	key, jkt, err := publicJWK(header.JWK, header.Algorithm)
	if err != nil {
		return proof{}, ErrInvalid
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return proof{}, ErrInvalid
	}
	var raw map[string]json.RawMessage
	if jsondocument.Decode(payload, &raw) != nil {
		return proof{}, ErrInvalid
	}
	var result proof
	if json.Unmarshal(payload, &result) != nil || result.ID == "" || result.Method == "" || result.URI == "" || result.IssuedAt == 0 || result.TokenHash == "" || !validJTI(result.ID) {
		return proof{}, ErrInvalid
	}
	result.alg, result.key, result.jkt, result.signed, result.signature = header.Algorithm, key, jkt, parts[0]+"."+parts[1], parts[2]
	signature, signatureErr := base64.RawURLEncoding.DecodeString(result.signature)
	if signatureErr != nil || signingMethod(header.Algorithm).Verify(result.signed, signature, key) != nil {
		return proof{}, ErrInvalid
	}
	return result, nil
}

func (p proof) valid(c Config, method, token, jkt string, now time.Time) bool {
	issued := time.Unix(p.IssuedAt, 0)
	lower := now.Add(-c.MaxAge - c.Skew)
	upper := now.Add(c.Skew)
	tokenHash := sha256.Sum256([]byte(token))
	return !now.IsZero() && !issued.Before(lower) && !issued.After(upper) && p.Method == method && p.URI == c.Resource && subtle.ConstantTimeCompare([]byte(p.TokenHash), []byte(base64.RawURLEncoding.EncodeToString(tokenHash[:]))) == 1 && subtle.ConstantTimeCompare([]byte(p.jkt), []byte(jkt)) == 1
}

func signingMethod(algorithm string) jwt.SigningMethod {
	if algorithm == "ES256" {
		return jwt.SigningMethodES256
	}
	return jwt.SigningMethodRS256
}

func validJTI(value string) bool {
	if len(value) < 16 || len(value) > maxJTIBytes {
		return false
	}
	for _, r := range value {
		if r < '!' || r > '~' || r == '"' || r == '\\' {
			return false
		}
	}
	return true
}

func validJKT(value string) bool {
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	return err == nil && len(decoded) == sha256.Size && base64.RawURLEncoding.EncodeToString(decoded) == value
}

func publicJWK(raw json.RawMessage, algorithm string) (crypto.PublicKey, string, error) {
	var fields map[string]json.RawMessage
	if jsondocument.Decode(raw, &fields) != nil || fields == nil || hasPrivateJWK(fields) {
		return nil, "", ErrInvalid
	}
	var key jose.JSONWebKey
	if json.Unmarshal(raw, &key) != nil || !key.Valid() || !key.IsPublic() || !algorithmKeyMatches(algorithm, key.Key) {
		return nil, "", ErrInvalid
	}
	thumbprint, err := key.Thumbprint(crypto.SHA256)
	if err != nil || len(thumbprint) != sha256.Size {
		return nil, "", ErrInvalid
	}
	return key.Key, base64.RawURLEncoding.EncodeToString(thumbprint), nil
}

func algorithmKeyMatches(algorithm string, key any) bool {
	switch value := key.(type) {
	case *ecdsa.PublicKey:
		return algorithm == "ES256" && value.Curve != nil && value.Curve.Params().Name == "P-256"
	case *rsa.PublicKey:
		return algorithm == "RS256" && value.N.BitLen() >= 2048 && value.N.BitLen() <= 8192 && value.E >= 3 && value.E%2 == 1
	default:
		return false
	}
}

func hasPrivateJWK(fields map[string]json.RawMessage) bool {
	for _, name := range []string{"d", "k", "p", "q", "dp", "dq", "qi", "oth"} {
		if _, found := fields[name]; found {
			return true
		}
	}
	return false
}

func digest(values ...string) string {
	h := sha256.New()
	for _, value := range values {
		_, _ = h.Write([]byte(value))
		_, _ = h.Write([]byte{0})
	}
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}
