package mcp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/dpop"
	"github.com/maldous/CircularQuay/internal/model"
	"github.com/modelcontextprotocol/go-sdk/auth"
)

// requireAccessToken accepts bearer tokens for ordinary authorities and the DPoP
// scheme only for authorities that explicitly select sender constraints. The SDK
// bearer middleware remains the sole writer of auth.TokenInfo to its private
// request context.
func requireAccessToken(verifier auth.TokenVerifier, config model.MCP, replay dpop.Store, metadataURL string, scopes []string) func(http.Handler) http.Handler {
	bearer := auth.RequireBearerToken(cachedTokenVerifier(verifier), &auth.RequireBearerTokenOptions{ResourceMetadataURL: metadataURL, Scopes: scopes})
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			scheme, token, ok := requestToken(r.Header.Values("Authorization"))
			if !ok {
				writeTokenChallenge(w, metadataURL, "Bearer", "")
				return
			}
			info, err := verifier(r.Context(), token, r)
			if err != nil || info == nil {
				writeTokenChallenge(w, metadataURL, scheme, "")
				return
			}
			requireDPoP, _ := info.Extra["dpop_required"].(bool)
			if scheme == "Bearer" && !requireDPoP {
				if len(r.Header.Values("DPoP")) != 0 {
					writeTokenChallenge(w, metadataURL, "Bearer", "")
					return
				}
				bearer(next).ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), verifiedTokenKey{}, verifiedToken{raw: token, info: info})))
				return
			}
			if scheme != "DPoP" || !requireDPoP || replay == nil {
				writeTokenChallenge(w, metadataURL, "DPoP", "")
				return
			}
			fingerprint, fingerprintOK := info.Extra["authority_fingerprint"].(string)
			jkt, jktOK := info.Extra["confirmation_jkt"].(string)
			authority, authorityOK := info.Extra["authority"].(string)
			if !fingerprintOK || !jktOK || !authorityOK || authority == "" {
				writeTokenChallenge(w, metadataURL, "DPoP", "")
				return
			}
			constraint := config.Authorities[authority].SenderConstraint
			if constraint == nil {
				writeTokenChallenge(w, metadataURL, "DPoP", "")
				return
			}
			proof := dpop.Verifier{Config: dpop.Config{Resource: config.Resource, MaxAge: seconds(constraint.ProofMaxAgeSeconds), Skew: seconds(constraint.ClockSkewSeconds)}, Store: replay}
			nextNonce, proofErr := proof.Verify(r.Context(), r, token, fingerprint, jkt, info.Expiration)
			var nonceErr *dpop.NonceError
			if errors.As(proofErr, &nonceErr) {
				writeTokenChallenge(w, metadataURL, "DPoP", nonceErr.Value)
				return
			}
			if proofErr != nil {
				writeTokenChallenge(w, metadataURL, "DPoP", "")
				return
			}
			// The proof was checked before the header is rewritten for the SDK's
			// private TokenInfo context. A DPoP token can never reach this point
			// through the Bearer path.
			copy := r.Clone(context.WithValue(r.Context(), verifiedTokenKey{}, verifiedToken{raw: token, info: info}))
			copy.Header = r.Header.Clone()
			copy.Header.Set("Authorization", "Bearer "+token)
			w.Header().Set("DPoP-Nonce", nextNonce)
			bearer(next).ServeHTTP(w, copy)
		})
	}
}

type verifiedTokenKey struct{}
type verifiedToken struct {
	raw  string
	info *auth.TokenInfo
}

func cachedTokenVerifier(next auth.TokenVerifier) auth.TokenVerifier {
	return func(ctx context.Context, raw string, request *http.Request) (*auth.TokenInfo, error) {
		if cached, ok := ctx.Value(verifiedTokenKey{}).(verifiedToken); ok && cached.raw == raw && cached.info != nil {
			return cached.info, nil
		}
		return next(ctx, raw, request)
	}
}

func requestToken(values []string) (string, string, bool) {
	if len(values) != 1 {
		return "", "", false
	}
	fields := strings.Fields(values[0])
	if len(fields) != 2 || fields[1] == "" {
		return "", "", false
	}
	if strings.EqualFold(fields[0], "bearer") {
		return "Bearer", fields[1], true
	}
	if strings.EqualFold(fields[0], "dpop") {
		return "DPoP", fields[1], true
	}
	return "", "", false
}

func seconds(value int) time.Duration { return time.Duration(value) * time.Second }

func writeTokenChallenge(w http.ResponseWriter, metadataURL, scheme, nonce string) {
	if nonce != "" {
		w.Header().Set("DPoP-Nonce", nonce)
		w.Header().Set("WWW-Authenticate", `DPoP error="use_dpop_nonce", resource_metadata=`+fmt.Sprintf("%q", metadataURL))
	} else {
		w.Header().Set("WWW-Authenticate", scheme+" resource_metadata="+fmt.Sprintf("%q", metadataURL))
	}
	http.Error(w, "invalid access token", http.StatusUnauthorized)
}
