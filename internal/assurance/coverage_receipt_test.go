package assurance

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/platform"
)

func TestCoverageReceiptBindsRawAndScoredCounters(t *testing.T) {
	audit, path := coverageReceiptFixture(t, "a.go", "unexecuted.go")
	miss := coverageProducerRow("unexecuted.go", "1.1,1.2 3 0")
	first := coverageProducerRow("a.go", "1.1,1.2 2 0")
	hit := coverageProducerRow("a.go", "1.1,1.2 2 8")
	raw := strings.Join([]string{atomicCoverageHeader, miss, first, hit, ""}, "\r\n")
	canonical := strings.Join([]string{atomicCoverageHeader, hit, miss, ""}, "\n")
	writeCoverageReceiptFixture(t, path, raw)

	check := audit.producedCoverageCheck(path)
	wantCheck := Check{Name: "statement_coverage", Required: true, Status: "failed", Code: "coverage_below_100_percent"}
	wantSummary := Coverage{Covered: 2, Total: 5, Percent: 40, Files: 2}
	if check != wantCheck || audit.report.Coverage != wantSummary {
		t.Fatalf("coverage check = %+v, summary = %+v", check, audit.report.Coverage)
	}
	verifyCoverageReceipt(t, audit.report.CoverageProvenance, raw, canonical)
	if err := WriteReport(audit.output, audit.report); err != nil {
		t.Fatal(err)
	}
	report, err := platform.ReadProtected(filepath.Join(audit.output, "report.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	var stored Report
	if err := json.Unmarshal(report, &stored); err != nil {
		t.Fatal(err)
	}
	verifyCoverageReceipt(t, stored.CoverageProvenance, raw, canonical)
	assertRawCoverageUnchanged(t, path, raw)
}

func TestCoverageReceiptAcceptsLargeRawProfileWithBoundedOutput(t *testing.T) {
	name, row := sizedProducerCoverageRow(1023, "a")
	audit, path := coverageReceiptFixture(t, name)
	hit := strings.TrimSuffix(row, "0") + "1"
	raw := atomicCoverageHeader + "\n" + strings.Repeat(hit+"\n", maximumCoverageProfileBytes/1024)
	canonical := atomicCoverageHeader + "\n" + hit + "\n"
	writeCoverageReceiptFixture(t, path, raw)

	check := audit.producedCoverageCheck(path)
	wantCheck := Check{Name: "statement_coverage", Required: true, Status: "passed"}
	wantSummary := Coverage{Covered: 1, Total: 1, Percent: 100, Files: 1}
	if check != wantCheck || audit.report.Coverage != wantSummary {
		t.Fatalf("coverage check = %+v, summary = %+v", check, audit.report.Coverage)
	}
	verifyCoverageReceipt(t, audit.report.CoverageProvenance, raw, canonical)
	assertRawCoverageUnchanged(t, path, raw)
}

func TestCoverageReceiptRefusesUnusableProducerEvidence(t *testing.T) {
	prefix := atomicCoverageHeader + "\n"
	valid := prefix + coverageProducerRow("a.go", "1.1,1.2 1 1") + "\n"
	tests := []struct {
		name    string
		prepare func(*testing.T, *auditRun, string)
	}{
		{"missing raw file", func(*testing.T, *auditRun, string) {}},
		{"missing source identity", func(t *testing.T, audit *auditRun, path string) {
			writeCoverageReceiptFixture(t, path, valid)
			audit.report.Source = nil
		}},
		{"empty profile", func(t *testing.T, _ *auditRun, path string) {
			writeCoverageReceiptFixture(t, path, "")
		}},
		{"broken row", func(t *testing.T, _ *auditRun, path string) {
			writeCoverageReceiptFixture(t, path, valid+prefix)
		}},
		{"unregistered source", func(t *testing.T, _ *auditRun, path string) {
			writeCoverageReceiptFixture(t, path, prefix+coverageProducerRow("untracked.go", "1.1,1.2 1 1")+"\n")
		}},
		{"oversize producer", func(t *testing.T, _ *auditRun, path string) {
			writeCoverageReceiptFixture(t, path, valid)
			if err := os.Truncate(path, maximumRawCoverageBytes+1); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			audit, path := coverageReceiptFixture(t, "a.go")
			prior := Coverage{Covered: 10, Total: 20, Percent: 50, Files: 1}
			audit.report.Coverage = prior
			test.prepare(t, &audit, path)
			check := audit.producedCoverageCheck(path)
			if check != missingCoverageCheck() || audit.report.CoverageProvenance != nil || audit.report.Coverage != prior {
				t.Fatalf("refusal changed coverage evidence: check = %+v, summary = %+v", check, audit.report.Coverage)
			}
		})
	}
}

func TestCoverageReceiptRefusesChangedRawName(t *testing.T) {
	_, path := coverageReceiptFixture(t, "a.go")
	profile := atomicCoverageHeader + "\n" + coverageProducerRow("a.go", "1.1,1.2 1 1") + "\n"
	writeCoverageReceiptFixture(t, path, profile)
	raw, err := openFixtureRuleInputForReplacement(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = raw.Close() }()
	original := path + "-original"
	if err := os.Rename(path, original); err != nil {
		t.Fatal(err)
	}
	writeCoverageReceiptFixture(t, path, profile)

	content, receipt := produceCoverage(path, raw, map[string]bool{"a.go": true})
	if content != nil || receipt != nil {
		t.Fatal("changed name yielded a coverage receipt")
	}
	assertRawCoverageUnchanged(t, original, profile)
	assertRawCoverageUnchanged(t, path, profile)
}

func TestCoverageReceiptRejectsChangedFileMetadata(t *testing.T) {
	_, path := coverageReceiptFixture(t, "a.go")
	profile := atomicCoverageHeader + "\n" + coverageProducerRow("a.go", "1.1,1.2 1 1") + "\n"
	writeCoverageReceiptFixture(t, path, profile)
	raw, err := platform.OpenProtected(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = raw.Close() }()
	before, err := raw.Stat()
	if err != nil {
		t.Fatal(err)
	}
	then := before.ModTime().Add(-time.Hour)
	if err := os.Chtimes(path, then, then); err != nil {
		t.Fatal(err)
	}
	if stableCoverageFile(path, raw, before) {
		t.Fatal("changed metadata passed the raw coverage identity check")
	}
}

func TestCoverageReceiptScoreRefusesMalformedCanonicalEvidence(t *testing.T) {
	prior := Coverage{Covered: 1, Total: 2, Percent: 50, Files: 1}
	result := prior
	profile := atomicCoverageHeader + "\n" + coverageProducerRow("a.go", "1.1,1.2 1 1") + "\nbroken row\n"
	if check := scoreCoverage(strings.NewReader(profile), &result); check != missingCoverageCheck() || result != prior {
		t.Fatalf("malformed canonical evidence altered the score: check = %+v, summary = %+v", check, result)
	}
}

func coverageReceiptFixture(t *testing.T, names ...string) (auditRun, string) {
	t.Helper()
	output := privateAssuranceDirectory(t, "coverage-receipt")
	source := &SourceIdentity{}
	for _, name := range names {
		source.Files = append(source.Files, SourceFile{Path: name})
	}
	return auditRun{output: output, report: Report{Source: source}}, filepath.Join(output, "coverage.out")
}

func writeCoverageReceiptFixture(t *testing.T, path, raw string) {
	t.Helper()
	if err := platform.CreateProtectedExclusive(path, nil); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := io.WriteString(file, raw)
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil {
		t.Fatalf("raw fixture write error = %v, close error = %v", writeErr, closeErr)
	}
}

func verifyCoverageReceipt(t *testing.T, got *CoverageProvenance, raw, canonical string) {
	t.Helper()
	want := CoverageProvenance{
		RawSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(raw))), RawBytes: int64(len(raw)),
		CanonicalSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(canonical))), CanonicalBytes: len(canonical),
	}
	if got == nil || *got != want {
		t.Fatalf("coverage receipt = %+v, want %+v", got, want)
	}
}

func assertRawCoverageUnchanged(t *testing.T, path, want string) {
	t.Helper()
	observed, err := os.ReadFile(path)
	if err != nil || string(observed) != want {
		t.Fatalf("raw evidence changed: bytes = %d, want %d, error = %v", len(observed), len(want), err)
	}
}
