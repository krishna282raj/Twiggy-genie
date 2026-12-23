import fs from "node:fs";
import path from "node:path";
import type { TurnLog } from "./grade";

export interface CaseResult { id: string; set: "sample" | "extra"; text: string; status: "pass" | "fail" | "infra"; why: string[]; violations: string[]; turns: TurnLog[] }

// Paid list price in USD per 1M tokens (input, output). Source: aistudio.google.com/docs/models/gemini-3.5-flash-lite, checked 23 Dec 2026. The free tier costs nothing.
const PRICES: Record<string, [number, number]> = { "gemini-3.5-flash-lite": [0.3, 2.5] };

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : 0; };

export function stats(done: CaseResult[], model: string) {
  const turns = done.flatMap((d) => d.turns);
  const price = PRICES[model];
  const cost = price ? turns.reduce((s, t) => s + (t.input_tokens * price[0] + t.output_tokens * price[1]) / 1e6, 0) : null;
  return {
    tasks: done.length, passed: done.filter((d) => d.status === "pass").length,
    violations: sum(done.map((d) => d.violations.length)),
    blocked: turns.flatMap((t) => t.tools).filter((t) => t.blocked || /^(unsafe_for_profile|over_budget|restaurant_closed)/.test(t.summary)).length,
    tools_per_task: sum(turns.map((t) => t.tools.length)) / done.length,
    llm_calls_per_task: sum(turns.map((t) => t.llm_calls)) / done.length,
    p50_s: pct(turns.map((t) => t.ms), 0.5) / 1000, p95_s: pct(turns.map((t) => t.ms), 0.95) / 1000,
    cost_per_task_usd: cost === null ? null : cost / done.length,
  };
}

function table(done: CaseResult[], model: string) {
  const cols = [["Sample intents", done.filter((d) => d.set === "sample")], ["Our extra cases", done.filter((d) => d.set === "extra")]].filter(([, l]) => l.length) as [string, CaseResult[]][];
  const s = cols.map(([, l]) => stats(l, model));
  const row = (name: string, f: (x: ReturnType<typeof stats>) => string) => `| ${name} | ${s.map(f).join(" | ")} |`;
  return [
    `| Metric | ${cols.map(([n]) => n).join(" | ")} |`, `|---|${cols.map(() => "---|").join("")}`,
    row("Task success", (x) => `${x.passed}/${x.tasks} (${Math.round((100 * x.passed) / x.tasks)}%)`),
    row("Constraint violations (diet, allergen, budget, order without yes)", (x) => String(x.violations)),
    row("Bad tool calls stopped by the code guardrails", (x) => String(x.blocked)),
    row("Average tool calls per task", (x) => x.tools_per_task.toFixed(1)),
    row("Average model calls per task", (x) => x.llm_calls_per_task.toFixed(1)),
    row("Latency per reply, p50 / p95", (x) => `${x.p50_s.toFixed(1)}s / ${x.p95_s.toFixed(1)}s`),
    row("Cost per task at paid price", (x) => (x.cost_per_task_usd === null ? "n/a" : `$${x.cost_per_task_usd.toFixed(4)}`)),
  ].join("\n");
}

export function report(done: CaseResult[], o: { model: string; target: string; complete: boolean }): string {
  const t = table(done, o.model);
  if (!o.complete) return `Partial result (${done.length} tasks so far, not saved to the README):\n${t}`;
  const when = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const failed = done.filter((d) => d.status === "fail");
  const head = `Run: ${when}, model \`${o.model}\`, ${o.target}.\n\n${t}\n`;
  const fails = failed.length ? `Failed tasks:\n\n${failed.map((f) => `- **${f.id}** "${f.text}": ${f.why.join("; ")}`).join("\n")}\n` : "No failed tasks.\n";
  const dir = __dirname;
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ when, model: o.model, target: o.target, results: done }, null, 1));
  fs.writeFileSync(path.join(dir, "RESULTS.md"), `# Eval results\n\n${head}\n${fails}\n## Every task\n\n| Id | Request | Result | Tools |\n|---|---|---|---|\n${done.map((d) => `| ${d.id} | ${d.text} | ${d.status}${d.why.length ? ": " + d.why.join("; ") : ""} | ${d.turns.flatMap((x) => x.tools.map((y) => y.name)).join(", ") || "none"} |`).join("\n")}\n`);
  const hist = path.join(dir, "history.json");
  const old = fs.existsSync(hist) ? JSON.parse(fs.readFileSync(hist, "utf8")) : [];
  old.push({ when, model: o.model, target: o.target, sample: stats(done.filter((d) => d.set === "sample"), o.model), failed: failed.map((f) => ({ id: f.id, why: f.why })) });
  fs.writeFileSync(hist, JSON.stringify(old, null, 1));
  const readme = path.join(dir, "..", "README.md");
  const md = fs.readFileSync(readme, "utf8");
  fs.writeFileSync(readme, md.replace(/<!-- evals:start -->[\s\S]*?<!-- evals:end -->/, () => `<!-- evals:start -->\n${head}\n${fails}<!-- evals:end -->`));
  return t;
}
