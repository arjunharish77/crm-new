import type { CommClaimableWorkload } from "../../../../packages/communication-contracts/src/index";
import type { DispatchMetrics } from "./types";

// In-memory latency recorder: bounded samples per (name, workload) for health/heartbeat summaries and
// the performance harness. No recipient or content ever reaches it (numbers only).

export type Percentiles = Readonly<{ count: number; p50: number; p95: number; p99: number; max: number; mean: number }>;

export function percentiles(values: readonly number[]): Percentiles {
  if (!values.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return {
    count: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((s, v) => s + v, 0) / sorted.length,
  };
}

export class MemoryMetrics implements DispatchMetrics {
  private samples = new Map<string, number[]>();
  private counters = new Map<string, number>();

  constructor(private readonly maxSamples = 10_000) {}

  observe(name: string, workload: CommClaimableWorkload, ms: number): void {
    const key = `${name}:${workload}`;
    const list = this.samples.get(key) ?? [];
    list.push(ms);
    if (list.length > this.maxSamples) list.shift();
    this.samples.set(key, list);
  }

  count(name: string, workload: CommClaimableWorkload): void {
    const key = `${name}:${workload}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  values(name: string, workload: CommClaimableWorkload): number[] {
    return [...(this.samples.get(`${name}:${workload}`) ?? [])];
  }

  summary(name: string, workload: CommClaimableWorkload): Percentiles {
    return percentiles(this.values(name, workload));
  }

  counter(name: string, workload: CommClaimableWorkload): number {
    return this.counters.get(`${name}:${workload}`) ?? 0;
  }
}
