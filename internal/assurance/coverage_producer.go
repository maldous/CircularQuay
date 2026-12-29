package assurance

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maximumRawCoverageBytes         = 32 << 20
	maximumCoverageProducerRowBytes = 1 << 20
	maximumCoverageProducerKeys     = 200_000
	maximumCoverageProducerNumber   = 10_000_000
	maximumCoverageProducerTotal    = 100_000_000
	atomicCoverageHeader            = "mode: atomic"
)

var errInvalidProducerCoverage = errors.New("invalid coverage producer profile")

type producerCoverageKey struct {
	path        string
	coordinates [4]uint64
}

type producerCoverageBlock struct {
	statements uint64
	count      uint64
}

// canonicalCoverage retains every validated coordinate, including unexecuted
// blocks. Repeated coordinates carry the maximum observed execution count.
func canonicalCoverage(raw io.Reader, tracked map[string]bool) ([]byte, error) {
	if raw == nil {
		return nil, errInvalidProducerCoverage
	}
	input := &io.LimitedReader{R: raw, N: maximumRawCoverageBytes + 1}
	reader := bufio.NewReaderSize(input, maximumCoverageProducerRowBytes+2)
	header, err := readProducerCoverageLine(reader)
	if err != nil || header != atomicCoverageHeader {
		return nil, errInvalidProducerCoverage
	}
	blocks := make(map[producerCoverageKey]producerCoverageBlock)
	if err := readProducerCoverageRows(reader, input, tracked, blocks); err != nil {
		return nil, err
	}
	return encodeProducerCoverage(blocks)
}

func readProducerCoverageRows(reader *bufio.Reader, input *io.LimitedReader, tracked map[string]bool, blocks map[producerCoverageKey]producerCoverageBlock) error {
	for {
		line, err := readProducerCoverageLine(reader)
		if err == io.EOF {
			return nil
		}
		if err != nil || input.N == 0 {
			return errInvalidProducerCoverage
		}
		key, block, err := parseProducerCoverageRow(line, tracked)
		if err != nil {
			return err
		}
		if err := mergeProducerCoverageRow(blocks, key, block); err != nil {
			return err
		}
	}
}

func readProducerCoverageLine(reader *bufio.Reader) (string, error) {
	line, err := reader.ReadSlice('\n')
	if err == io.EOF && len(line) == 0 {
		return "", io.EOF
	}
	if err != nil {
		return "", errInvalidProducerCoverage
	}
	line = bytes.TrimSuffix(line[:len(line)-1], []byte{'\r'})
	if len(line) > maximumCoverageProducerRowBytes || !utf8.Valid(line) {
		return "", errInvalidProducerCoverage
	}
	return string(line), nil
}

func parseProducerCoverageRow(line string, tracked map[string]bool) (producerCoverageKey, producerCoverageBlock, error) {
	parts := coverageLine.FindStringSubmatch(line)
	if parts == nil {
		return producerCoverageKey{}, producerCoverageBlock{}, errInvalidProducerCoverage
	}
	name, err := ownedCoveragePath(parts[1])
	if err != nil || !tracked[name] || !safeRepositoryPath(name) {
		return producerCoverageKey{}, producerCoverageBlock{}, errInvalidProducerCoverage
	}
	coordinates, err := parseProducerCoverageCoordinates(parts[2:6])
	if err != nil {
		return producerCoverageKey{}, producerCoverageBlock{}, err
	}
	statements, statementErr := parseProducerCoverageNumber(parts[6], maximumCoverageProducerNumber)
	count, countErr := parseProducerCoverageNumber(parts[7], math.MaxUint64)
	if statementErr != nil || countErr != nil {
		return producerCoverageKey{}, producerCoverageBlock{}, errInvalidProducerCoverage
	}
	return producerCoverageKey{name, coordinates}, producerCoverageBlock{statements, count}, nil
}

func parseProducerCoverageCoordinates(fields []string) ([4]uint64, error) {
	var coordinates [4]uint64
	for index := range coordinates {
		number, err := parseProducerCoverageNumber(fields[index], maximumCoverageProducerNumber)
		if err != nil || number == 0 {
			return [4]uint64{}, errInvalidProducerCoverage
		}
		coordinates[index] = number
	}
	if slices.Compare(coordinates[:2], coordinates[2:]) > 0 {
		return [4]uint64{}, errInvalidProducerCoverage
	}
	return coordinates, nil
}

func parseProducerCoverageNumber(text string, maximum uint64) (uint64, error) {
	if len(text) > 1 && text[0] == '0' {
		return 0, errInvalidProducerCoverage
	}
	number, err := strconv.ParseUint(text, 10, 64)
	if err != nil || number > maximum {
		return 0, errInvalidProducerCoverage
	}
	return number, nil
}

func mergeProducerCoverageRow(blocks map[producerCoverageKey]producerCoverageBlock, key producerCoverageKey, row producerCoverageBlock) error {
	previous, exists := blocks[key]
	if exists && previous.statements != row.statements {
		return errInvalidProducerCoverage
	}
	if !exists && len(blocks) >= maximumCoverageProducerKeys {
		return errInvalidProducerCoverage
	}
	row.count = max(previous.count, row.count)
	blocks[key] = row
	return nil
}

func encodeProducerCoverage(blocks map[producerCoverageKey]producerCoverageBlock) ([]byte, error) {
	keys := make([]producerCoverageKey, 0, len(blocks))
	var statements uint64
	for key, row := range blocks {
		keys = append(keys, key)
		statements += row.statements
	}
	if statements == 0 || statements > maximumCoverageProducerTotal {
		return nil, errInvalidProducerCoverage
	}
	slices.SortFunc(keys, compareProducerCoverageKeys)
	result := []byte(atomicCoverageHeader + "\n")
	for _, key := range keys {
		row := blocks[key]
		p := key.coordinates
		result = fmt.Appendf(result, "%s%s:%d.%d,%d.%d %d %d\n", modulePrefix, key.path,
			p[0], p[1], p[2], p[3], row.statements, row.count)
		if len(result) > maximumCoverageProfileBytes {
			return nil, errInvalidProducerCoverage
		}
	}
	return result, nil
}

func compareProducerCoverageKeys(a, b producerCoverageKey) int {
	if names := strings.Compare(a.path, b.path); names != 0 {
		return names
	}
	return slices.Compare(a.coordinates[:], b.coordinates[:])
}
