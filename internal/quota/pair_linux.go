//go:build linux

package quota

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/jsondocument"
	"github.com/maldous/CircularQuay/internal/platform"
)

// Provisioned by the authenticated build, never the repository being fetched,
// caller environment, a download or the selection documents themselves. These
// are public identities only. A build without trust inputs cannot use a helper.
var (
	publisherKey         string
	issuerKey            string
	pairRoot             string
	pairRevision         string
	pairTarget           string
	pairBuilder          string
	pairEvidence         string
	pairFreshnessSeconds string
)

type pairTrust struct {
	publisher, issuer                   ed25519.PublicKey
	revision, target, builder, evidence string
	maxAge                              int64
}

type signedDocument struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

type releasePair struct {
	Purpose      string `json:"purpose"`
	Repository   string `json:"repository"`
	Revision     string `json:"revision"`
	Builder      string `json:"builder"`
	Target       string `json:"target"`
	Protocol     int    `json:"protocol"`
	CallerDigest string `json:"caller_sha256"`
	CallerSize   int64  `json:"caller_size"`
	HelperDigest string `json:"helper_sha256"`
	HelperSize   int64  `json:"helper_size"`
	Evidence     string `json:"evidence_sha256"`
}

type pairAuthorization struct {
	Purpose    string `json:"purpose"`
	PairDigest string `json:"pair_sha256"`
	UID        int    `json:"uid"`
	Revision   uint64 `json:"revision"`
	Issued     int64  `json:"issued"`
	Expires    int64  `json:"expires"`
	Revoked    bool   `json:"revoked"`
}

func linkedPairTrust() (pairTrust, error) {
	return parsePairTrust(publisherKey, issuerKey, pairRevision, pairTarget, pairBuilder, pairEvidence, pairFreshnessSeconds)
}

func parsePairTrust(publisherKey, issuerKey, pairRevision, pairTarget, pairBuilder, pairEvidence, pairFreshnessSeconds string) (pairTrust, error) {
	maxAge, err := strconv.ParseInt(pairFreshnessSeconds, 10, 64)
	if err != nil || maxAge <= 0 || publisherKey == issuerKey || pairBuilder == "" {
		return pairTrust{}, ErrUnsupported
	}
	if !pairHex(publisherKey, ed25519.PublicKeySize) || !pairHex(issuerKey, ed25519.PublicKeySize) {
		return pairTrust{}, ErrUnsupported
	}
	if !pairHex(pairRevision, 20) || !pairHex(pairEvidence, sha256.Size) || !validPairTarget(pairTarget) {
		return pairTrust{}, ErrUnsupported
	}
	publisher, _ := hex.DecodeString(publisherKey)
	issuer, _ := hex.DecodeString(issuerKey)
	return pairTrust{publisher, issuer, pairRevision, pairTarget, pairBuilder, pairEvidence, maxAge}, nil
}

func validPairTarget(target string) bool {
	variant, ok := strings.CutPrefix(target, "linux/"+runtime.GOARCH+"/")
	return ok && variant != "" && !strings.ContainsAny(variant, "/ \t\r\n")
}

func pairHex(s string, size int) bool {
	if len(s) != 2*size || strings.ToLower(s) != s || s == strings.Repeat("0", len(s)) {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func pairDigest(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func decodePairPart(text string) ([]byte, bool) {
	raw, err := base64.StdEncoding.Strict().DecodeString(text)
	return raw, err == nil && len(raw) > 0 && base64.StdEncoding.EncodeToString(raw) == text
}

// The signature authenticates the supplied bytes. Parsing and re-marshalling
// untrusted JSON before verification would make byte identity ambiguous.
func verifyPairDocument(raw []byte, key ed25519.PublicKey, dst any) error {
	var signed signedDocument
	if len(key) != ed25519.PublicKeySize || len(raw) > 16<<10 || jsondocument.Decode(raw, &signed) != nil {
		return ErrUnsupported
	}
	body, okBody := decodePairPart(signed.Payload)
	sig, okSig := decodePairPart(signed.Signature)
	if !okBody || !okSig || !ed25519.Verify(key, body, sig) || jsondocument.Decode(body, dst) != nil {
		return ErrUnsupported
	}
	return nil
}

func (trust pairTrust) matches(pair releasePair) bool {
	return pair.Purpose == "cq-quota-pair-v1" && pair.Repository == "maldous/CircularQuay" &&
		pair.Protocol == helperProtocolVersion && pair.Revision == trust.revision &&
		pair.Builder == trust.builder && pair.Target == trust.target && pair.Evidence == trust.evidence &&
		pair.validArtifacts()
}

func (pair releasePair) validArtifacts() bool {
	return pair.CallerSize > 0 && pair.HelperSize > 0 &&
		pairHex(pair.CallerDigest, sha256.Size) && pairHex(pair.HelperDigest, sha256.Size) &&
		pair.CallerDigest != pair.HelperDigest
}

func (auth pairAuthorization) current(now, maxAge int64) bool {
	return auth.Issued > 0 && auth.Issued <= now && now < auth.Expires &&
		now-auth.Issued < maxAge && !auth.Revoked
}

type quotaSelection struct {
	pair          releasePair
	authorization pairAuthorization
}

func (trust pairTrust) verify(pair, permit []byte, epoch uint64, digest string, uid int, now int64) (quotaSelection, error) {
	var selection quotaSelection
	if epoch == 0 || uid <= 0 || pairDigest(permit) != digest || trust.publisher.Equal(trust.issuer) {
		return quotaSelection{}, ErrUnsupported
	}
	if verifyPairDocument(pair, trust.publisher, &selection.pair) != nil || !trust.matches(selection.pair) {
		return quotaSelection{}, ErrUnsupported
	}
	if verifyPairDocument(permit, trust.issuer, &selection.authorization) != nil {
		return quotaSelection{}, ErrUnsupported
	}
	auth := selection.authorization
	if !auth.authorizes(pair, uid, epoch) || !auth.current(now, trust.maxAge) {
		return quotaSelection{}, ErrUnsupported
	}
	return selection, nil
}

func (auth pairAuthorization) authorizes(pair []byte, uid int, epoch uint64) bool {
	return auth.Purpose == "cq-quota-authorization-v1" && auth.UID == uid &&
		auth.Revision == epoch && auth.PairDigest == pairDigest(pair)
}

// Hash the running image, never argv[0] or a replacement at its original name.
func (pair releasePair) matchesCaller() bool {
	return pair.matchesCallerWithOpen(os.Open)
}

func (pair releasePair) matchesCallerWithOpen(open func(string) (*os.File, error)) bool {
	file, err := open("/proc/self/exe")
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != pair.CallerSize || pair.CallerSize > 128<<20 {
		return false
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, pair.CallerSize+1))
	return err == nil && n == pair.CallerSize && hex.EncodeToString(h.Sum(nil)) == pair.CallerDigest
}

type admissionKey struct{}

// PrepareNative establishes descriptor isolation at CLI startup. Absence of
// admission blocks only operations that depend on native quota inspection.
func PrepareNative(ctx context.Context) context.Context {
	return prepareNative(ctx, linkedPairTrust, platform.AdmitNativeSocketHelpers)
}

func prepareNative(ctx context.Context, loadTrust func() (pairTrust, error), admit func() (platform.NativeSocketAdmission, error)) context.Context {
	if _, err := loadTrust(); err != nil {
		return ctx
	}
	admission, err := admit()
	if err != nil {
		return ctx
	}
	return context.WithValue(ctx, admissionKey{}, admission)
}

type pairReadOperations struct {
	loadTrust     func() (pairTrust, error)
	withSelection func(string, func([]byte, []byte, uint64, string) error) error
	uid           func() int
	now           func() time.Time
	matchesCaller func(releasePair) bool
	openImage     func(string, string, int64) (*platform.VerifiedExecutable, error)
	readQuota     func(context.Context, platform.NativeSocketAdmission, *platform.VerifiedExecutable, *os.File) (Status, error)
}

func readPairedQuota(ctx context.Context, directory *os.File) (Status, error) {
	return readPairedQuotaWithOperations(ctx, directory, pairReadOperations{
		loadTrust:     linkedPairTrust,
		withSelection: withPairSelection,
		uid:           os.Geteuid,
		now:           time.Now,
		matchesCaller: releasePair.matchesCaller,
		openImage:     platform.OpenQuotaImage,
		readQuota:     readNativeHelperQuota,
	})
}

func readPairedQuotaWithOperations(ctx context.Context, directory *os.File, ops pairReadOperations) (Status, error) {
	admission, ok := ctx.Value(admissionKey{}).(platform.NativeSocketAdmission)
	trust, err := ops.loadTrust()
	if !ok || err != nil {
		return Status{}, ErrUnsupported
	}
	var result Status
	err = ops.withSelection(pairRoot, func(pair, permit []byte, epoch uint64, digest string) error {
		selection, err := trust.verify(pair, permit, epoch, digest, ops.uid(), ops.now().Unix())
		if err != nil || !ops.matchesCaller(selection.pair) {
			return ErrUnsupported
		}
		result, err = selection.read(ctx, admission, directory, trust.maxAge, ops)
		return err
	})
	if err != nil {
		return Status{}, err
	}
	return result, nil
}

func (s quotaSelection) read(ctx context.Context, admission platform.NativeSocketAdmission, directory *os.File, maxAge int64, ops pairReadOperations) (Status, error) {
	image, err := ops.openImage(pairRoot, s.pair.HelperDigest, s.pair.HelperSize)
	if err != nil {
		return Status{}, ErrUnsupported
	}
	defer image.Close()
	// Recheck after both potentially expensive hashes. Keep the selection
	// lock through the exchange so an update cannot race the admitted pair.
	if !s.authorization.current(ops.now().Unix(), maxAge) {
		return Status{}, ErrUnsupported
	}
	status, err := ops.readQuota(ctx, admission, image, directory)
	if !s.authorization.current(ops.now().Unix(), maxAge) {
		return Status{}, ErrUnsupported
	}
	return status, err
}
