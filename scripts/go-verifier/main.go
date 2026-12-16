// Command go-verifier checks every SpecDOM final stop condition using live
// command output, committed benchmark telemetry, and README/DATA.md contracts.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var expectedFields = []string{
	"run_id",
	"mode",
	"spa",
	"step_idx",
	"prompt_tokens_est",
	"kv_prefix_preserved",
	"speculation_status",
	"action_latency_ms",
	"leaked_mutations",
	"rebound_tier",
}

var expectedSpas = map[string]int{
	"shop":   4,
	"ticker": 5,
	"shadow": 5,
	"grid":   4,
	"modal":  4,
}

var modeLabels = map[string]string{
	"baseline_a11y": "BaselineFullA11y",
	"specdom_diff":  "SpecDOMDiffOnly",
	"specdom_full":  "SpecDOMFull",
}

var validModes = map[string]bool{
	"baseline_a11y": true,
	"specdom_diff":  true,
	"specdom_full":  true,
}

var validStatuses = map[string]bool{
	"hit":              true,
	"miss":             true,
	"skipped_mutating": true,
	"disabled":         true,
}

var validTiers = map[int]bool{0: true, 1: true, 2: true, 3: true}

type Row struct {
	RunID             string  `json:"run_id"`
	Mode              string  `json:"mode"`
	Spa               string  `json:"spa"`
	StepIdx           int     `json:"step_idx"`
	PromptTokensEst   int     `json:"prompt_tokens_est"`
	KVPrefixPreserved bool    `json:"kv_prefix_preserved"`
	SpeculationStatus string  `json:"speculation_status"`
	ActionLatencyMs   float64 `json:"action_latency_ms"`
	LeakedMutations   int     `json:"leaked_mutations"`
	ReboundTier       int     `json:"rebound_tier"`
}

type ModeSummary struct {
	Mode             string  `json:"mode"`
	MeanPromptTokens float64 `json:"meanPromptTokens"`
	P50LatencyMs     float64 `json:"p50LatencyMs"`
	P95LatencyMs     float64 `json:"p95LatencyMs"`
	LeakedMutations  int     `json:"leakedMutations"`
	CompletionRate   float64 `json:"completionRate"`
}

type BenchOutputs struct {
	JSONL  string `json:"jsonl"`
	SQLite string `json:"sqlite"`
	Report string `json:"report"`
}

type BenchSummary struct {
	RunID              string        `json:"runId"`
	SimulatedThinkMs   int           `json:"simulatedThinkMs"`
	Modes              []ModeSummary `json:"modes"`
	PromptReductionPct float64       `json:"promptReductionPct"`
	P50ImprovementMs   float64       `json:"p50ImprovementMs"`
	LeakedMutations    int           `json:"leakedMutations"`
	Outputs            BenchOutputs  `json:"outputs"`
}

type sqliteStats struct {
	Cols         []string `json:"cols"`
	Count        int      `json:"count"`
	DistinctRuns int      `json:"distinctRuns"`
	RunID        string   `json:"runId"`
	Leaks        int      `json:"leaks"`
	Table        int      `json:"table"`
}

type Check struct {
	Name   string
	Passed bool
	Detail string
}

type CommandResult struct {
	Label    string
	Command  string
	ExitCode int
	Duration time.Duration
	Stdout   string
	Stderr   string
	RunErr   error
}

type Verifier struct {
	root    string
	checks  []Check
	outputs []CommandResult
}

func (v *Verifier) check(name string, passed bool, detail string) bool {
	v.checks = append(v.checks, Check{Name: name, Passed: passed, Detail: detail})
	return passed
}

func (v *Verifier) path(parts ...string) string {
	all := append([]string{v.root}, parts...)
	return filepath.Join(all...)
}

func runCommand(ctx context.Context, root, label, bin string, args ...string) CommandResult {
	started := time.Now()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = root
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	res := CommandResult{
		Label:    label,
		Command:  strings.TrimSpace(bin + " " + strings.Join(args, " ")),
		Duration: time.Since(started),
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		RunErr:   err,
	}
	if err == nil {
		res.ExitCode = 0
	} else {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.ExitCode = exitErr.ExitCode()
		} else {
			res.ExitCode = -1
		}
	}
	return res
}

func round2(value float64) float64 {
	return math.Round(value*100) / 100
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	position := float64(len(sorted)-1) * p
	lower := int(math.Floor(position))
	upper := int(math.Ceil(position))
	low := sorted[lower]
	high := sorted[upper]
	return low + (high-low)*(position-float64(lower))
}

func computeSummaries(rows []Row) map[string]ModeSummary {
	out := make(map[string]ModeSummary)
	for mode := range validModes {
		var modeRows []Row
		for _, row := range rows {
			if row.Mode == mode {
				modeRows = append(modeRows, row)
			}
		}
		summary := ModeSummary{Mode: mode}
		if len(modeRows) == 0 {
			out[mode] = summary
			continue
		}
		tokenSum := 0
		latencies := make([]float64, 0, len(modeRows))
		for _, row := range modeRows {
			tokenSum += row.PromptTokensEst
			latencies = append(latencies, row.ActionLatencyMs)
			summary.LeakedMutations += row.LeakedMutations
		}
		summary.MeanPromptTokens = round2(float64(tokenSum) / float64(len(modeRows)))
		sort.Float64s(latencies)
		summary.P50LatencyMs = round2(percentile(latencies, 0.5))
		summary.P95LatencyMs = round2(percentile(latencies, 0.95))
		out[mode] = summary
	}
	return out
}

func parseJSONL(path string) ([]Row, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) == 1 && lines[0] == "" {
		return nil, fmt.Errorf("JSONL file is empty")
	}
	rows := make([]Row, 0, len(lines))
	expectedSet := make(map[string]bool, len(expectedFields))
	for _, field := range expectedFields {
		expectedSet[field] = true
	}
	for i, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			return nil, fmt.Errorf("line %d is blank", i+1)
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			return nil, fmt.Errorf("line %d invalid JSON: %w", i+1, err)
		}
		if len(raw) != len(expectedFields) {
			return nil, fmt.Errorf("line %d has %d fields, expected %d", i+1, len(raw), len(expectedFields))
		}
		for key := range raw {
			if !expectedSet[key] {
				return nil, fmt.Errorf("line %d has unexpected field %q", i+1, key)
			}
		}
		for _, field := range expectedFields {
			if _, ok := raw[field]; !ok {
				return nil, fmt.Errorf("line %d missing field %q", i+1, field)
			}
		}
		dec := json.NewDecoder(strings.NewReader(line))
		dec.DisallowUnknownFields()
		var row Row
		if err := dec.Decode(&row); err != nil {
			return nil, fmt.Errorf("line %d schema/type error: %w", i+1, err)
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func validateRows(rows []Row) error {
	if len(rows) == 0 {
		return fmt.Errorf("no rows")
	}
	runID := rows[0].RunID
	if strings.TrimSpace(runID) == "" {
		return fmt.Errorf("empty run_id")
	}
	type key struct{ mode, spa string }
	counts := make(map[key]int)
	stepSeen := make(map[key]map[int]bool)
	statusByMode := make(map[string]map[string]int)
	tierByMode := make(map[string]map[int]int)
	kvByMode := make(map[string]map[bool]int)
	for i, row := range rows {
		line := i + 1
		if row.RunID != runID {
			return fmt.Errorf("line %d run_id %q differs from %q", line, row.RunID, runID)
		}
		if !validModes[row.Mode] {
			return fmt.Errorf("line %d invalid mode %q", line, row.Mode)
		}
		if _, ok := expectedSpas[row.Spa]; !ok {
			return fmt.Errorf("line %d invalid spa %q", line, row.Spa)
		}
		if row.StepIdx < 0 {
			return fmt.Errorf("line %d negative step_idx %d", line, row.StepIdx)
		}
		if row.PromptTokensEst <= 0 {
			return fmt.Errorf("line %d prompt_tokens_est must be positive", line)
		}
		if !validStatuses[row.SpeculationStatus] {
			return fmt.Errorf("line %d invalid speculation_status %q", line, row.SpeculationStatus)
		}
		if math.IsNaN(row.ActionLatencyMs) || math.IsInf(row.ActionLatencyMs, 0) || row.ActionLatencyMs < 0 {
			return fmt.Errorf("line %d invalid action_latency_ms %v", line, row.ActionLatencyMs)
		}
		if row.LeakedMutations < 0 {
			return fmt.Errorf("line %d negative leaked_mutations %d", line, row.LeakedMutations)
		}
		if row.LeakedMutations != 0 {
			return fmt.Errorf("line %d non-zero leaked_mutations %d", line, row.LeakedMutations)
		}
		if !validTiers[row.ReboundTier] {
			return fmt.Errorf("line %d invalid rebound_tier %d", line, row.ReboundTier)
		}
		if row.Mode == "baseline_a11y" || row.Mode == "specdom_diff" {
			if row.SpeculationStatus != "disabled" {
				return fmt.Errorf("line %d mode %s must have speculation_status=disabled, got %q", line, row.Mode, row.SpeculationStatus)
			}
		}
		if row.Mode == "baseline_a11y" {
			expectedKV := row.StepIdx == 0
			if row.KVPrefixPreserved != expectedKV {
				return fmt.Errorf("line %d baseline kv_prefix_preserved=%v, expected %v", line, row.KVPrefixPreserved, expectedKV)
			}
		} else if !row.KVPrefixPreserved {
			return fmt.Errorf("line %d mode %s must preserve kv prefix", line, row.Mode)
		}
		k := key{row.Mode, row.Spa}
		if stepSeen[k] == nil {
			stepSeen[k] = make(map[int]bool)
		}
		if stepSeen[k][row.StepIdx] {
			return fmt.Errorf("line %d duplicate step_idx %d for %s/%s", line, row.StepIdx, row.Mode, row.Spa)
		}
		stepSeen[k][row.StepIdx] = true
		counts[k]++
		if statusByMode[row.Mode] == nil {
			statusByMode[row.Mode] = make(map[string]int)
		}
		statusByMode[row.Mode][row.SpeculationStatus]++
		if tierByMode[row.Mode] == nil {
			tierByMode[row.Mode] = make(map[int]int)
		}
		tierByMode[row.Mode][row.ReboundTier]++
		if kvByMode[row.Mode] == nil {
			kvByMode[row.Mode] = make(map[bool]int)
		}
		kvByMode[row.Mode][row.KVPrefixPreserved]++
	}
	for mode := range validModes {
		for spa, steps := range expectedSpas {
			k := key{mode, spa}
			if counts[k] != steps {
				return fmt.Errorf("mode %s spa %s has %d rows, expected %d", mode, spa, counts[k], steps)
			}
			for step := 0; step < steps; step++ {
				if !stepSeen[k][step] {
					return fmt.Errorf("mode %s spa %s missing step_idx %d", mode, spa, step)
				}
			}
		}
	}
	totalExpected := len(validModes) * 0
	for _, steps := range expectedSpas {
		totalExpected += steps
	}
	totalExpected *= len(validModes)
	if len(rows) != totalExpected {
		return fmt.Errorf("total rows %d, expected %d", len(rows), totalExpected)
	}
	for _, status := range []string{"hit", "miss", "skipped_mutating"} {
		if statusByMode["specdom_full"][status] == 0 {
			return fmt.Errorf("specdom_full missing speculation_status %q", status)
		}
	}
	if tierByMode["specdom_full"][2] == 0 {
		return fmt.Errorf("specdom_full missing rebound_tier 2 (stale-ref rebinding)")
	}
	return nil
}

func nodeSQLiteScript() string {
	return `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.VERIFY_DB);
const cols = db.prepare("PRAGMA table_info(step_metrics)").all().map(r => r.name);
const count = db.prepare("SELECT COUNT(*) AS n FROM step_metrics").get().n;
const run = db.prepare("SELECT COUNT(DISTINCT run_id) AS n, MIN(run_id) AS id, COALESCE(SUM(leaked_mutations),0) AS leaks FROM step_metrics").get();
const table = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='step_metrics'").get().n;
console.log(JSON.stringify({ cols, count, distinctRuns: run.n, runId: run.id, leaks: run.leaks, table }));
db.close();`
}

type rowKey struct{ mode, spa string }

func validateSQLite(ctx context.Context, root, dbPath string, rows []Row) error {
	info, err := os.Stat(dbPath)
	if err != nil {
		return fmt.Errorf("stat sqlite: %w", err)
	}
	if info.Size() == 0 {
		return fmt.Errorf("sqlite file is empty")
	}
	header := make([]byte, 16)
	f, err := os.Open(dbPath)
	if err != nil {
		return fmt.Errorf("open sqlite: %w", err)
	}
	_, readErr := f.Read(header)
	f.Close()
	if readErr != nil {
		return fmt.Errorf("read sqlite header: %w", readErr)
	}
	if string(header) != "SQLite format 3\x00" {
		return fmt.Errorf("invalid SQLite file header")
	}
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", nodeSQLiteScript())
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "VERIFY_DB="+dbPath)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("node sqlite query failed: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	var stats sqliteStats
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout.String())), &stats); err != nil {
		return fmt.Errorf("parse sqlite stats: %w", err)
	}
	if stats.Table != 1 {
		return fmt.Errorf("table step_metrics missing")
	}
	if len(stats.Cols) != len(expectedFields) {
		return fmt.Errorf("sqlite has %d columns, expected %d", len(stats.Cols), len(expectedFields))
	}
	for i, field := range expectedFields {
		if stats.Cols[i] != field {
			return fmt.Errorf("sqlite column %d is %q, expected %q", i, stats.Cols[i], field)
		}
	}
	if stats.Count != len(rows) {
		return fmt.Errorf("sqlite row count %d != JSONL count %d", stats.Count, len(rows))
	}
	if stats.DistinctRuns != 1 {
		return fmt.Errorf("sqlite has %d distinct run_ids, expected 1", stats.DistinctRuns)
	}
	if stats.RunID != rows[0].RunID {
		return fmt.Errorf("sqlite run_id %q != JSONL run_id %q", stats.RunID, rows[0].RunID)
	}
	if stats.Leaks != 0 {
		return fmt.Errorf("sqlite leaked_mutations sum = %d", stats.Leaks)
	}
	return nil
}

func parseBenchSummary(stdout string) (*BenchSummary, error) {
	start := strings.Index(stdout, "{")
	if start < 0 {
		return nil, fmt.Errorf("no JSON object found in stdout")
	}
	var summary BenchSummary
	dec := json.NewDecoder(strings.NewReader(stdout[start:]))
	if err := dec.Decode(&summary); err != nil {
		return nil, err
	}
	return &summary, nil
}

func validateBenchSummary(summary *BenchSummary, expectLabel string) error {
	if strings.TrimSpace(summary.RunID) == "" {
		return fmt.Errorf("%s: missing runId", expectLabel)
	}
	if len(summary.Modes) != 3 {
		return fmt.Errorf("%s: expected 3 modes, got %d", expectLabel, len(summary.Modes))
	}
	byMode := make(map[string]ModeSummary)
	for _, mode := range summary.Modes {
		if !validModes[mode.Mode] {
			return fmt.Errorf("%s: unknown mode %q", expectLabel, mode.Mode)
		}
		byMode[mode.Mode] = mode
		if mode.CompletionRate < 1 {
			return fmt.Errorf("%s: %s completionRate %.4f < 1", expectLabel, mode.Mode, mode.CompletionRate)
		}
		if mode.LeakedMutations != 0 {
			return fmt.Errorf("%s: %s leakedMutations=%d", expectLabel, mode.Mode, mode.LeakedMutations)
		}
	}
	for mode := range validModes {
		if _, ok := byMode[mode]; !ok {
			return fmt.Errorf("%s: missing mode %s", expectLabel, mode)
		}
	}
	if summary.PromptReductionPct < 50 {
		return fmt.Errorf("%s: promptReductionPct %.2f < 50", expectLabel, summary.PromptReductionPct)
	}
	if summary.LeakedMutations != 0 {
		return fmt.Errorf("%s: leakedMutations=%d", expectLabel, summary.LeakedMutations)
	}
	if !(summary.P50ImprovementMs > 0) {
		return fmt.Errorf("%s: p50ImprovementMs %.2f is not positive", expectLabel, summary.P50ImprovementMs)
	}
	if !(byMode["specdom_full"].P50LatencyMs < byMode["specdom_diff"].P50LatencyMs) {
		return fmt.Errorf("%s: specdom_full p50 %.2f is not lower than specdom_diff p50 %.2f", expectLabel, byMode["specdom_full"].P50LatencyMs, byMode["specdom_diff"].P50LatencyMs)
	}
	return nil
}

func validateReport(report string, runID string) error {
	if !strings.Contains(report, runID) {
		return fmt.Errorf("report does not contain run_id %q", runID)
	}
	for mode, label := range modeLabels {
		if !strings.Contains(report, "| "+label+" |") {
			return fmt.Errorf("report missing mode row for %s (%s)", mode, label)
		}
		for spa := range expectedSpas {
			needle := fmt.Sprintf("| %s | %s | yes |", label, spa)
			if !strings.Contains(report, needle) {
				return fmt.Errorf("report missing completed row %q", needle)
			}
		}
	}
	if strings.Contains(report, "**FAIL**") {
		return fmt.Errorf("report contains a FAIL threshold")
	}
	if strings.Count(report, "**PASS**") < 4 {
		return fmt.Errorf("report expected at least 4 PASS threshold lines, got %d", strings.Count(report, "**PASS**"))
	}
	return nil
}

func checkDocs(root string) error {
	dataPath := filepath.Join(root, "DATA.md")
	dataBytes, err := os.ReadFile(dataPath)
	if err != nil {
		return fmt.Errorf("read DATA.md: %w", err)
	}
	dataDoc := string(dataBytes)
	for _, field := range expectedFields {
		if !strings.Contains(dataDoc, field) {
			return fmt.Errorf("DATA.md missing field %q", field)
		}
	}
	if !strings.Contains(strings.ToLower(dataDoc), "copy-paste") {
		return fmt.Errorf("DATA.md missing copy-paste prompt")
	}
	for mode := range validModes {
		if !strings.Contains(dataDoc, mode) {
			return fmt.Errorf("DATA.md missing mode %q", mode)
		}
	}
	if !strings.Contains(dataDoc, "step_metrics") {
		return fmt.Errorf("DATA.md missing step_metrics table documentation")
	}
	readmeBytes, err := os.ReadFile(filepath.Join(root, "README.md"))
	if err != nil {
		return fmt.Errorf("read README.md: %w", err)
	}
	readme := string(readmeBytes)
	for _, needle := range []string{"pnpm bench", "SpecDOMFull", "DATA.md"} {
		if !strings.Contains(readme, needle) {
			return fmt.Errorf("README.md missing %q", needle)
		}
	}
	return nil
}

func validateReadmeNumbers(root string, rows []Row) error {
	readmeBytes, err := os.ReadFile(filepath.Join(root, "README.md"))
	if err != nil {
		return err
	}
	readme := string(readmeBytes)
	summaries := computeSummaries(rows)
	baseline := summaries["baseline_a11y"]
	diffOnly := summaries["specdom_diff"]
	full := summaries["specdom_full"]
	promptReduction := round2((1 - full.MeanPromptTokens/baseline.MeanPromptTokens) * 100)
	p50Improvement := round2(diffOnly.P50LatencyMs - full.P50LatencyMs)
	if !strings.Contains(readme, rows[0].RunID) {
		return fmt.Errorf("README run ID missing; committed data run ID is %s", rows[0].RunID)
	}
	for mode, label := range modeLabels {
		s := summaries[mode]
		row := fmt.Sprintf("| %s | 100.00%% | %.2f | %.2f | %.2f | %d |", label, s.MeanPromptTokens, s.P50LatencyMs, s.P95LatencyMs, s.LeakedMutations)
		if !strings.Contains(readme, row) {
			return fmt.Errorf("README missing measured row %q", row)
		}
	}
	if !strings.Contains(readme, fmt.Sprintf("**%.2f%%**", promptReduction)) {
		return fmt.Errorf("README missing measured prompt reduction **%.2f%%**", promptReduction)
	}
	if !strings.Contains(readme, fmt.Sprintf("**%.2f ms**", p50Improvement)) {
		return fmt.Errorf("README missing measured p50 improvement **%.2f ms**", p50Improvement)
	}
	if !strings.Contains(readme, "**0**") {
		return fmt.Errorf("README missing measured leaked mutation count **0**")
	}
	return nil
}

func truncateTail(text string, max int) string {
	text = strings.TrimSpace(text)
	if len(text) <= max {
		return text
	}
	return "...(truncated)...\n" + text[len(text)-max:]
}

func truncateHead(text string, max int) string {
	text = strings.TrimSpace(text)
	if len(text) <= max {
		return text
	}
	return text[:max] + "\n...(truncated)..."
}

func writeReport(root string, checks []Check, outputs []CommandResult, started time.Time, overall bool) (string, error) {
	var b strings.Builder
	b.WriteString("# SpecDOM Final Verification Report\n\n")
	b.WriteString(fmt.Sprintf("- Generated: %s\n", time.Now().UTC().Format(time.RFC3339)))
	b.WriteString(fmt.Sprintf("- Verifier: `scripts/go-verifier/main.go` (run via `pnpm verify`)\n"))
	b.WriteString(fmt.Sprintf("- Duration: %.2fs\n", time.Since(started).Seconds()))
	if overall {
		b.WriteString("- Overall: **PASS**\n\n")
	} else {
		b.WriteString("- Overall: **FAIL**\n\n")
	}
	b.WriteString("## Stop Conditions\n\n")
	b.WriteString("| Check | Result | Detail |\n")
	b.WriteString("| --- | --- | --- |\n")
	for _, c := range checks {
		result := "PASS"
		if !c.Passed {
			result = "FAIL"
		}
		detail := strings.ReplaceAll(c.Detail, "|", "\\|")
		detail = strings.ReplaceAll(detail, "\n", " ")
		b.WriteString(fmt.Sprintf("| %s | %s | %s |\n", c.Name, result, detail))
	}
	b.WriteString("\n## Live Command Outputs\n")
	for _, out := range outputs {
		b.WriteString(fmt.Sprintf("\n### %s (exit %d, %.2fs)\n\n", out.Label, out.ExitCode, out.Duration.Seconds()))
		b.WriteString(fmt.Sprintf("Command: `%s`\n\n```text\n", out.Command))
		combined := strings.TrimSpace(out.Stdout)
		if strings.TrimSpace(out.Stderr) != "" {
			if combined != "" {
				combined += "\n"
			}
			combined += out.Stderr
		}
		b.WriteString(truncateTail(combined, 4000))
		b.WriteString("\n```\n")
	}
	reportPath := filepath.Join(root, "data", "verification_report.md")
	if err := os.MkdirAll(filepath.Dir(reportPath), 0o755); err != nil {
		return reportPath, err
	}
	if err := os.WriteFile(reportPath, []byte(b.String()), 0o644); err != nil {
		return reportPath, err
	}
	return reportPath, nil
}

func main() {
	defaultRoot, err := os.Getwd()
	if err != nil {
		defaultRoot = "."
	}
	rootFlag := flag.String("root", defaultRoot, "SpecDOM repository root")
	flag.Parse()
	root, err := filepath.Abs(*rootFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "resolve root: %v\n", err)
		os.Exit(1)
	}
	started := time.Now()
	v := &Verifier{root: root}
	ctx := context.Background()

	requiredFiles := []string{
		"specdom-development-plan.md",
		"CLAUDE.md",
		"package.json",
		"tsconfig.json",
		"DATA.md",
		"README.md",
		"src/runtime.ts",
		"src/bench/runner.ts",
		"src/cli/index.ts",
		"src/mcp/server.ts",
		"fixtures/spas/server.ts",
		"tests/bench-runner.test.ts",
		"data/specdom.db",
		"data/bench_runs.jsonl",
		"data/bench_report.md",
	}
	var missing []string
	for _, rel := range requiredFiles {
		info, statErr := os.Stat(v.path(rel))
		if statErr != nil || info.IsDir() || info.Size() == 0 {
			missing = append(missing, rel)
		}
	}
	v.check("Required files exist and are non-empty", len(missing) == 0, func() string {
		if len(missing) == 0 {
			return fmt.Sprintf("%d required files present", len(requiredFiles))
		}
		return "missing/empty: " + strings.Join(missing, ", ")
	}())

	docErr := checkDocs(root)
	if docErr == nil {
		v.check("DATA.md documents all 10 fields + copy-paste prompt; README documents pnpm bench/SpecDOMFull", true, "all documented fields and README markers found")
	} else {
		v.check("DATA.md documents all 10 fields + copy-paste prompt; README documents pnpm bench/SpecDOMFull", false, docErr.Error())
	}

	// 1. pnpm typecheck
	typecheck := runCommand(ctx, root, "pnpm typecheck", "pnpm", "typecheck")
	v.outputs = append(v.outputs, typecheck)
	typecheckCombined := typecheck.Stdout + "\n" + typecheck.Stderr
	typecheckErr := ""
	if typecheck.RunErr != nil {
		typecheckErr = fmt.Sprintf("exit code %d", typecheck.ExitCode)
	} else if strings.Contains(typecheckCombined, "error TS") {
		typecheckErr = "output contains TS errors"
	}
	v.check("pnpm typecheck exits 0 with zero errors", typecheckErr == "", func() string {
		if typecheckErr == "" {
			return fmt.Sprintf("exit 0 in %.2fs", typecheck.Duration.Seconds())
		}
		return typecheckErr
	}())

	// 2. pnpm test
	tests := runCommand(ctx, root, "pnpm test", "pnpm", "test")
	v.outputs = append(v.outputs, tests)
	testCombined := tests.Stdout + "\n" + tests.Stderr
	testFilesRe := regexp.MustCompile(`Test Files\s+(\d+) passed \((\d+)\)`)
	numberTestsRe := regexp.MustCompile(`Tests\s+(\d+) passed \((\d+)\)`)
	testFilesMatch := testFilesRe.FindStringSubmatch(testCombined)
	testsMatch := numberTestsRe.FindStringSubmatch(testCombined)
	testErr := ""
	if tests.RunErr != nil {
		testErr = fmt.Sprintf("exit code %d", tests.ExitCode)
	} else if strings.Contains(testCombined, " failed") || regexp.MustCompile(`(?m)^\s*FAIL\b`).MatchString(testCombined) {
		testErr = "test output reports failures"
	} else if testFilesMatch == nil || testsMatch == nil {
		testErr = "could not parse passing vitest summary"
	} else if testFilesMatch[1] != testFilesMatch[2] || testsMatch[1] != testsMatch[2] {
		testErr = "passed counts do not match totals"
	}
	v.check("pnpm test exits 0 with 100% tests passing", testErr == "", func() string {
		if testErr != "" {
			return testErr
		}
		return fmt.Sprintf("%s test files, %s tests passed in %.2fs", testFilesMatch[1], testsMatch[1], tests.Duration.Seconds())
	}())

	// 3. Live benchmark into a temp output directory so committed telemetry stays intact.
	tmpDir, tmpErr := os.MkdirTemp("", "specdom-verify-bench-")
	if tmpErr != nil {
		v.check("pnpm bench runs live benchmark and meets thresholds", false, "mkdir temp: "+tmpErr.Error())
	} else {
		defer os.RemoveAll(tmpDir)
		bench := runCommand(ctx, root, "pnpm bench (fresh run)", "pnpm", "bench", "--", "--out-dir", tmpDir, "--think-ms", "400")
		v.outputs = append(v.outputs, bench)
		freshErr := ""
		var summary *BenchSummary
		if bench.RunErr != nil {
			freshErr = fmt.Sprintf("exit code %d: %s", bench.ExitCode, truncateTail(bench.Stderr, 400))
		} else {
			parsed, parseErr := parseBenchSummary(bench.Stdout)
			if parseErr != nil {
				freshErr = "parse bench summary: " + parseErr.Error()
			} else {
				summary = parsed
				if err := validateBenchSummary(summary, "fresh bench"); err != nil {
					freshErr = err.Error()
				}
			}
		}
		detail := ""
		if freshErr != "" {
			detail = freshErr
		} else {
			byMode := make(map[string]ModeSummary)
			for _, m := range summary.Modes {
				byMode[m.Mode] = m
			}
			detail = fmt.Sprintf("run %s: prompt reduction %.2f%%, p50 diff %.2f ms vs full %.2f ms (win %.2f ms), leaked %d, all modes 100%% completion",
				summary.RunID, summary.PromptReductionPct,
				byMode["specdom_diff"].P50LatencyMs, byMode["specdom_full"].P50LatencyMs,
				summary.P50ImprovementMs, summary.LeakedMutations)
		}
		v.check("pnpm bench runs live benchmark and meets thresholds", freshErr == "", detail)

		if freshErr == "" && summary != nil {
			freshOutputsErr := ""
			freshRows, jsonlErr := parseJSONL(filepath.Join(tmpDir, "bench_runs.jsonl"))
			if jsonlErr != nil {
				freshOutputsErr = "JSONL: " + jsonlErr.Error()
			} else if err := validateRows(freshRows); err != nil {
				freshOutputsErr = "JSONL schema: " + err.Error()
			} else if freshRows[0].RunID != summary.RunID {
				freshOutputsErr = fmt.Sprintf("JSONL run_id %s != summary runId %s", freshRows[0].RunID, summary.RunID)
			} else if err := validateSQLite(ctx, root, filepath.Join(tmpDir, "specdom.db"), freshRows); err != nil {
				freshOutputsErr = "SQLite: " + err.Error()
			} else if reportBytes, readErr := os.ReadFile(filepath.Join(tmpDir, "bench_report.md")); readErr != nil {
				freshOutputsErr = "report: " + readErr.Error()
			} else if err := validateReport(string(reportBytes), summary.RunID); err != nil {
				freshOutputsErr = "report: " + err.Error()
			}
			v.check("Fresh benchmark outputs (JSONL/SQLite/report) satisfy schema and thresholds", freshOutputsErr == "", func() string {
				if freshOutputsErr != "" {
					return freshOutputsErr
				}
				return fmt.Sprintf("%d JSONL rows mirrored in SQLite, report PASS lines verified", 66)
			}())
		} else {
			v.check("Fresh benchmark outputs (JSONL/SQLite/report) satisfy schema and thresholds", false, "skipped because live bench failed")
		}
	}

	// 4. Committed telemetry + docs consistency.
	committedRows, committedErr := parseJSONL(v.path("data", "bench_runs.jsonl"))
	if committedErr != nil {
		v.check("Committed data/bench_runs.jsonl satisfies 10-field schema", false, committedErr.Error())
	} else if err := validateRows(committedRows); err != nil {
		v.check("Committed data/bench_runs.jsonl satisfies 10-field schema", false, err.Error())
	} else {
		v.check("Committed data/bench_runs.jsonl satisfies 10-field schema", true, fmt.Sprintf("66 rows, run %s, 3 modes x 5 SPAs, zero leaked mutations", committedRows[0].RunID))
		summaries := computeSummaries(committedRows)
		baseline := summaries["baseline_a11y"]
		diffOnly := summaries["specdom_diff"]
		full := summaries["specdom_full"]
		promptReduction := round2((1 - full.MeanPromptTokens/baseline.MeanPromptTokens) * 100)
		p50Win := diffOnly.P50LatencyMs - full.P50LatencyMs
		committedThresholdOK := promptReduction >= 50 && full.LeakedMutations == 0 && p50Win > 0
		v.check("Committed benchmark meets >=50% token reduction, 0 leaks, positive p50 win", committedThresholdOK,
			fmt.Sprintf("prompt reduction %.2f%%, leaked %d, p50 diff %.2f ms vs full %.2f ms (win %.2f ms)",
				promptReduction, full.LeakedMutations, diffOnly.P50LatencyMs, full.P50LatencyMs, p50Win))
		if err := validateSQLite(ctx, root, v.path("data", "specdom.db"), committedRows); err != nil {
			v.check("Committed data/specdom.db mirrors JSONL schema and rows", false, err.Error())
		} else {
			v.check("Committed data/specdom.db mirrors JSONL schema and rows", true, "step_metrics has all 10 columns, 66 rows, matching run_id, 0 leaks")
		}
		reportBytes, reportErr := os.ReadFile(v.path("data", "bench_report.md"))
		if reportErr != nil {
			v.check("Committed data/bench_report.md contains real run ID and PASS thresholds", false, reportErr.Error())
		} else if err := validateReport(string(reportBytes), committedRows[0].RunID); err != nil {
			v.check("Committed data/bench_report.md contains real run ID and PASS thresholds", false, err.Error())
		} else {
			v.check("Committed data/bench_report.md contains real run ID and PASS thresholds", true, "run ID matches JSONL, all modes 100% complete, 4 threshold PASS lines, 0 FAIL")
		}
		if err := validateReadmeNumbers(root, committedRows); err != nil {
			v.check("README.md embeds only the real measured numbers from committed data", false, err.Error())
		} else {
			v.check("README.md embeds only the real measured numbers from committed data", true,
				fmt.Sprintf("README table, prompt reduction %.2f%%, p50 win %.2f ms, and run ID match committed telemetry", promptReduction, p50Win))
		}
	}
	if committedErr != nil {
		v.check("Committed benchmark meets >=50% token reduction, 0 leaks, positive p50 win", false, "skipped because JSONL invalid")
		v.check("Committed data/specdom.db mirrors JSONL schema and rows", false, "skipped because JSONL invalid")
		v.check("Committed data/bench_report.md contains real run ID and PASS thresholds", false, "skipped because JSONL invalid")
		v.check("README.md embeds only the real measured numbers from committed data", false, "skipped because JSONL invalid")
	}

	allPassed := true
	for _, c := range v.checks {
		if !c.Passed {
			allPassed = false
			break
		}
	}
	reportPath, reportErr := writeReport(root, v.checks, v.outputs, started, allPassed)
	fmt.Println("SpecDOM Go Verifier")
	fmt.Println("===================")
	for _, c := range v.checks {
		status := "PASS"
		if !c.Passed {
			status = "FAIL"
		}
		fmt.Printf("[%s] %s — %s\n", status, c.Name, c.Detail)
	}
	if reportErr != nil {
		fmt.Fprintf(os.Stderr, "write verification report: %v\n", reportErr)
		allPassed = false
	} else {
		rel, relErr := filepath.Rel(root, reportPath)
		if relErr != nil || strings.HasPrefix(rel, "..") {
			rel = reportPath
		}
		fmt.Printf("\nVerification report: %s\n", rel)
	}
	if allPassed {
		fmt.Println("Overall: PASS — all stop conditions satisfied")
	} else {
		fmt.Println("Overall: FAIL — one or more stop conditions failed")
		os.Exit(1)
	}
}
