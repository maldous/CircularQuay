package assurance

import "testing"

func TestSonarMeasuresRejectRepeatedEvidence(t *testing.T) {
	coverage := sonarMeasure{Metric: "coverage", Value: "100"}
	duplication := sonarMeasure{Metric: "duplicated_lines_density", Value: "0"}
	for _, repeated := range []sonarMeasure{
		coverage, duplication,
		{Metric: "coverage", Value: "85"},
		{Metric: "duplicated_lines_density", Value: "3"},
	} {
		for _, rows := range [][]sonarMeasure{
			{repeated, coverage, duplication}, {coverage, duplication, repeated},
		} {
			before := SonarSummary{AnalysisID: "fixture"}
			got := before
			err := recordSonarMeasures(rows, &got)
			if err == nil || got != before {
				t.Errorf("repeated %s returned coverage=%v duplication=%v err=%v", repeated.Metric, got.Coverage, got.Duplication, err)
			}
		}
	}
}

func TestSonarMeasuresPreserveUniqueEvidence(t *testing.T) {
	valid := []sonarMeasure{{Metric: "coverage", Value: "100"}, {Metric: "duplicated_lines_density", Value: "0"}}
	if got := (SonarSummary{}); recordSonarMeasures(valid, &got) != nil || got != (SonarSummary{Coverage: 100}) {
		t.Fatal("boundary percentages changed")
	}
	rows := []sonarMeasure{{Metric: "duplicated_lines_density", Value: "2.5"}, {Metric: "coverage", Value: "94"}}
	got := SonarSummary{AnalysisID: "fixture"}
	want := SonarSummary{AnalysisID: "fixture", Coverage: 94, Duplication: 2.5}
	if err := recordSonarMeasures(rows, &got); err != nil || got != want {
		t.Fatalf("unique evidence changed: %+v, %v", got, err)
	}
	for _, invalid := range [][]sonarMeasure{rows[:1], rows[1:], {{Metric: "coverage", Value: "NaN"}, rows[0]}} {
		if recordSonarMeasures(invalid, &SonarSummary{}) == nil {
			t.Fatal("missing or invalid evidence accepted")
		}
	}
}

func TestSonarMeasuresUnrequestedPercentCannotSatisfyCoverage(t *testing.T) {
	other := sonarMeasure{Metric: "line_coverage", Value: "100"}
	duplicate := sonarMeasure{Metric: "duplicated_lines_density", Value: "0"}
	before := SonarSummary{AnalysisID: "counters", Coverage: 51}
	got := before
	if err := recordSonarMeasures([]sonarMeasure{other, duplicate}, &got); err == nil || got != before {
		t.Fatalf("missing combined coverage changed the summary: %+v, %v", got, err)
	}
	rows := []sonarMeasure{other, {Metric: "coverage", Value: "96.5"}, duplicate}
	if err := recordSonarMeasures(rows, &got); err != nil || got.Coverage != 96.5 || got.AnalysisID != before.AnalysisID {
		t.Fatalf("unrelated percentage displaced combined coverage: %+v, %v", got, err)
	}
}
