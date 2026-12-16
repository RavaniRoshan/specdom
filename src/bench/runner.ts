import type { BenchSummary } from "../types.js";

export interface BenchmarkOptions {
  outputDir: string;
  simulatedThinkMs: number;
}

export async function runBenchmarkSuite(_opts: BenchmarkOptions): Promise<BenchSummary> {
  throw new Error("Benchmark runner not implemented yet");
}
