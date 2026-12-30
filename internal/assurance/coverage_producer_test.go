package assurance

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
)

func TestCanonicalCoverageProducerPreservesUnionAndOrdersCoordinates(t *testing.T) {
	tracked := map[string]bool{"zé.go": true, "a.go": true}
	lines := []string{
		coverageProducerRow("zé.go", "1.1,1.2 2 0"),
		coverageProducerRow("a.go", "10.2,10.3 1 0"),
		coverageProducerRow("a.go", "2.2,10.3 1 7"),
		coverageProducerRow("a.go", "2.2,10.3 1 0"),
		coverageProducerRow("a.go", "2.2,10.3 1 18446744073709551615"),
		coverageProducerRow("a.go", "2.2,9.20 1 3"),
		coverageProducerRow("a.go", "2.10,2.10 0 0"),
		coverageProducerRow("a.go", "10000000.10000000,10000000.10000000 10000000 1"),
	}
	input := atomicCoverageHeader + "\r\n" + strings.Join(lines, "\r\n") + "\r\n"
	want := atomicCoverageHeader + "\n" + strings.Join([]string{lines[5], lines[4], lines[6], lines[1], lines[7], lines[0]}, "\n") + "\n"
	canonical, err := canonicalCoverage(strings.NewReader(input), tracked)
	if err != nil || string(canonical) != want {
		t.Fatalf("canonical = %s, err = %v", canonical, err)
	}
	summary, err := ParseCoverage(bytes.NewReader(canonical))
	if err != nil || summary.Covered != 10_000_002 || summary.Total != 10_000_005 || summary.Files != 2 {
		t.Fatalf("coverage summary = %+v, err = %v", summary, err)
	}
}

func TestCanonicalCoverageProducerRefusesIncompleteOrInvalidRows(t *testing.T) {
	tracked := map[string]bool{"a.go": true, "excluded.go": false, "a_test.go": true, "nul\x00.go": true, "control\x01.go": true}
	row := coverageProducerRow("a.go", "1.1,1.2 1 1")
	header := atomicCoverageHeader + "\n"
	invalid := map[string]string{
		"empty input":        "",
		"non-atomic mode":    "mode: count\n" + row + "\n",
		"header has no LF":   atomicCoverageHeader,
		"row has no LF":      header + row,
		"truncated tail":     header + row + "\n" + modulePrefix + "a.go:1.1",
		"extra blank line":   header + row + "\n\n",
		"invalid utf8":       header + coverageProducerRow("bad\xff.go", "1.1,1.2 1 1") + "\n",
		"no statements":      header + coverageProducerRow("a.go", "1.1,1.2 0 1") + "\n",
		"foreign namespace":  header + "other.example/a.go:1.1,1.2 1 1\n",
		"not registered":     header + coverageProducerRow("unknown.go", "1.1,1.2 1 1") + "\n",
		"excluded":           header + coverageProducerRow("excluded.go", "1.1,1.2 1 1") + "\n",
		"test file":          header + coverageProducerRow("a_test.go", "1.1,1.2 1 1") + "\n",
		"noncanonical path":  header + coverageProducerRow("./a.go", "1.1,1.2 1 1") + "\n",
		"nul in path":        header + coverageProducerRow("nul\x00.go", "1.1,1.2 1 1") + "\n",
		"control in path":    header + coverageProducerRow("control\x01.go", "1.1,1.2 1 1") + "\n",
		"statement conflict": header + row + "\n" + coverageProducerRow("a.go", "1.1,1.2 2 1") + "\n",
	}
	for name, input := range invalid {
		t.Run(name, func(t *testing.T) {
			assertCoverageProducerRefuses(t, strings.NewReader(input), tracked)
		})
	}
	assertCoverageProducerRefuses(t, nil, tracked)
	assertCoverageProducerRefuses(t, io.MultiReader(strings.NewReader(header+row+"\n"), failedProducerCoverageRead{}), tracked)
}

type failedProducerCoverageRead struct{}

func (failedProducerCoverageRead) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestCanonicalCoverageProducerRefusesNoncanonicalNumbers(t *testing.T) {
	tracked := map[string]bool{"a.go": true}
	for _, values := range []string{
		"0.1,1.2 1 1",
		"01.1,1.2 1 1",
		"1.1,1.02 1 1",
		"1.1,1.2 01 1",
		"1.1,1.2 1 01",
		"1.1,1.2 +1 1",
		"1.1,1.2 1 -1",
		"10000001.1,10000001.2 1 1",
		"1.3,1.2 1 1",
		"1.1,1.2 10000001 1",
		"1.1,1.2 1 18446744073709551616",
	} {
		t.Run(values, func(t *testing.T) {
			input := atomicCoverageHeader + "\n" + coverageProducerRow("a.go", values) + "\n"
			assertCoverageProducerRefuses(t, strings.NewReader(input), tracked)
		})
	}
}

func TestCanonicalCoverageProducerBoundsCompleteRawInput(t *testing.T) {
	const rowBytes = 1024
	header := atomicCoverageHeader + "\n"
	name, row := sizedProducerCoverageRow(rowBytes-1, "a")
	last, tail := sizedProducerCoverageRow((maximumRawCoverageBytes-len(header))%rowBytes-1, "b")
	tracked := map[string]bool{name: true, last: true}
	length := (maximumRawCoverageBytes - len(header)) / rowBytes
	input := header + strings.Repeat(row+"\n", length) + tail + "\n"
	got, err := canonicalCoverage(strings.NewReader(input), tracked)
	if err != nil || string(got) != header+row+"\n"+tail+"\n" {
		t.Fatalf("exact raw byte limit was not retained: %v", err)
	}
	assertCoverageProducerRefuses(t, io.MultiReader(strings.NewReader(input), strings.NewReader(row+"\n")), tracked)
}

func TestCanonicalCoverageProducerBoundsLineLength(t *testing.T) {
	name, row := sizedProducerCoverageRow(maximumCoverageProducerRowBytes, "a")
	tracked := map[string]bool{name: true}
	input := atomicCoverageHeader + "\r\n" + row + "\r\n"
	got, err := canonicalCoverage(strings.NewReader(input), tracked)
	if err != nil || string(got) != atomicCoverageHeader+"\n"+row+"\n" {
		t.Fatalf("exact row byte limit was not retained: %v", err)
	}
	for _, n := range []int{1, 2} {
		name, oversized := sizedProducerCoverageRow(maximumCoverageProducerRowBytes+n, "a")
		input := atomicCoverageHeader + "\n" + oversized + "\n"
		assertCoverageProducerRefuses(t, strings.NewReader(input), map[string]bool{name: true})
	}
}

func TestCanonicalCoverageProducerRejectsTooManyDistinctCoordinates(t *testing.T) {
	tracked := map[string]bool{"a.go": true}
	var input strings.Builder
	input.WriteString(atomicCoverageHeader + "\n")
	for i := 1; i <= maximumCoverageProducerKeys; i++ {
		fmt.Fprintf(&input, "%sa.go:%d.1,%d.2 1 0\n", modulePrefix, i, i)
	}
	input.WriteString(coverageProducerRow("a.go", "1.1,1.2 1 3") + "\n")
	got, err := canonicalCoverage(strings.NewReader(input.String()), tracked)
	if err != nil || !bytes.HasPrefix(got, []byte(atomicCoverageHeader+"\n"+coverageProducerRow("a.go", "1.1,1.2 1 3")+"\n")) {
		t.Fatalf("duplicate could not merge at coordinate limit: %v", err)
	}
	fmt.Fprintf(&input, "%sa.go:%d.1,%d.2 1 0\n", modulePrefix, maximumCoverageProducerKeys+1, maximumCoverageProducerKeys+1)
	assertCoverageProducerRefuses(t, strings.NewReader(input.String()), tracked)
}

func TestCanonicalCoverageProducerBoundsOutputBytesAndStatements(t *testing.T) {
	name, _ := sizedProducerCoverageRow(maximumCoverageProducerRowBytes-100, "a")
	var oversized strings.Builder
	oversized.WriteString(atomicCoverageHeader + "\n")
	for i := 1; i <= 17; i++ {
		fmt.Fprintf(&oversized, "%s%s:%d.1,%d.2 1 0\n", modulePrefix, name, i, i)
	}
	assertCoverageProducerRefuses(t, strings.NewReader(oversized.String()), map[string]bool{name: true})

	tracked := map[string]bool{"a.go": true}
	var excessive strings.Builder
	excessive.WriteString(atomicCoverageHeader + "\n")
	for i := 1; i <= 10; i++ {
		fmt.Fprintf(&excessive, "%sa.go:%d.1,%d.2 10000000 0\n", modulePrefix, i, i)
	}
	if _, err := canonicalCoverage(strings.NewReader(excessive.String()), tracked); err != nil {
		t.Fatalf("exact statement limit not retained: %v", err)
	}
	excessive.WriteString(coverageProducerRow("a.go", "11.1,11.2 1 0") + "\n")
	assertCoverageProducerRefuses(t, strings.NewReader(excessive.String()), tracked)
}

func coverageProducerRow(path, values string) string {
	return modulePrefix + path + ":" + values
}

func sizedProducerCoverageRow(width int, letter string) (string, string) {
	const suffix = ":1.1,1.2 1 0"
	name := strings.Repeat(letter, width-len(modulePrefix)-len(suffix)-len(".go")) + ".go"
	return name, modulePrefix + name + suffix
}

func assertCoverageProducerRefuses(t *testing.T, input io.Reader, tracked map[string]bool) {
	t.Helper()
	if got, err := canonicalCoverage(input, tracked); !errors.Is(err, errInvalidProducerCoverage) || got != nil {
		t.Fatalf("invalid stream yielded %d bytes and error %v", len(got), err)
	}
}
