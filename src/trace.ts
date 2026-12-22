// Every step is traced to traces/<day>.jsonl: what triggered it, which agent ran, what entered its context,
// which model at what cost, what it did and why. Full context text goes to traces/context/<hash>.txt.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BuiltContext } from "./context.js";

export interface TraceRecord {
  ts: string;
  step: "event" | "context" | "model" | "action" | "decision" | "control";
  event_id?: string;
  trigger?: string;
  run_id?: string;
  agent?: string;
  agent_version?: number;
  context?: { hash: string; total_tokens: number; budget_tokens: number; sources: { source: string; tokens: number; truncated: boolean }[]; missing: string[] };
  model?: { name: string; input_tokens: number; output_tokens: number; cost_usd: number };
  action?: { tool: string; key: string; tier: string; state: string; rule: string | null };
  reason?: string;
  [k: string]: unknown;
}

export class Tracer {
  readonly records: TraceRecord[] = [];
  constructor(private dir: string | null) {
    if (dir) mkdirSync(join(dir, "context"), { recursive: true });
  }
  write(r: TraceRecord): void {
    this.records.push(r);
    if (this.dir) appendFileSync(join(this.dir, `${r.ts.slice(0, 10)}.jsonl`), JSON.stringify(r) + "\n");
  }
  context(ctx: BuiltContext): TraceRecord["context"] {
    if (this.dir) {
      const f = join(this.dir, "context", `${ctx.hash}.txt`);
      if (!existsSync(f)) writeFileSync(f, ctx.sections.map(s => `### ${s.source} (${s.form}, ${s.tokens} tokens${s.truncated ? ", cut" : ""})\n${s.text}`).join("\n\n"));
    }
    return {
      hash: ctx.hash, total_tokens: ctx.total_tokens, budget_tokens: ctx.budget_tokens, missing: ctx.missing,
      sources: ctx.sections.map(s => ({ source: s.source, tokens: s.tokens, truncated: s.truncated })),
    };
  }
}
