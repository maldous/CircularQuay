package assurance

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"

	"github.com/maldous/CircularQuay/internal/platform"
)

// CoverageProvenance binds the unchanged private Go output to the exact
// consolidated profile scored by the audit and independently rebuilt in CI.
type CoverageProvenance struct {
	RawSHA256       string `json:"raw_sha256"`
	RawBytes        int64  `json:"raw_bytes"`
	CanonicalSHA256 string `json:"canonical_sha256"`
	CanonicalBytes  int    `json:"canonical_bytes"`
}

func missingCoverageCheck() Check {
	return Check{Name: "statement_coverage", Required: true, Status: "failed", Code: "coverage_missing_or_invalid"}
}

// producedCoverageCheck is reserved for output of the audit's own test step.
// Arbitrary input to ParseCoverage still has the original hard size limit.
func (audit *auditRun) producedCoverageCheck(path string) Check {
	if audit.report.Source == nil {
		return missingCoverageCheck()
	}
	tracked := make(map[string]bool, len(audit.report.Source.Files))
	for _, file := range audit.report.Source.Files {
		tracked[file.Path] = true
	}
	raw, err := platform.OpenProtected(path, false)
	if err != nil {
		return missingCoverageCheck()
	}
	content, receipt := produceCoverage(path, raw, tracked)
	if err := raw.Close(); err != nil || receipt == nil {
		return missingCoverageCheck()
	}
	audit.report.CoverageProvenance = receipt
	return scoreCoverage(bytes.NewReader(content), &audit.report.Coverage)
}

func produceCoverage(path string, raw *os.File, tracked map[string]bool) ([]byte, *CoverageProvenance) {
	before, err := raw.Stat()
	if err != nil || before.Size() < 1 || before.Size() > maximumRawCoverageBytes {
		return nil, nil
	}
	hash := sha256.New()
	reader := &io.LimitedReader{R: raw, N: before.Size() + 1}
	content, err := canonicalCoverage(io.TeeReader(reader, hash), tracked)
	if err != nil || reader.N != 1 || !stableCoverageFile(path, raw, before) {
		return nil, nil
	}
	return content, &CoverageProvenance{
		RawSHA256: hex.EncodeToString(hash.Sum(nil)), RawBytes: before.Size(),
		CanonicalSHA256: digest(content), CanonicalBytes: len(content),
	}
}

func stableCoverageFile(path string, raw *os.File, before os.FileInfo) bool {
	after, err := raw.Stat()
	named, nameErr := os.Lstat(path)
	return err == nil && nameErr == nil && os.SameFile(before, after) && os.SameFile(after, named) &&
		before.Mode() == after.Mode() && before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}
