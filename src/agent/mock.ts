// Scripted "models" for tests and for demos without an API key. They obey the same Llm interface as Gemini.
import type { Llm, LlmRequest, LlmEvent, Part, ToolCall, Turn } from "./llm";

export interface ScriptCtx { history: Turn[]; step: number; lastUserText: string; system: string }
export type ScriptStep = { text?: string; calls?: { name: string; args: Record<string, unknown> }[] };
export type Script = (ctx: ScriptCtx) => ScriptStep | Promise<ScriptStep>;

export class ScriptedLlm implements Llm {
  constructor(private script: Script) {}
  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    // step = number of model turns since the last real user message
    let step = 0;
    for (let i = req.history.length - 1; i >= 0; i--) {
      const t = req.history[i];
      if (t.role === "user" && t.parts.some((p) => p.text !== undefined)) break;
      if (t.role === "model") step++;
    }
    const lastUser = [...req.history].reverse().find((t) => t.role === "user" && t.parts.some((p) => p.text !== undefined));
    const out = await this.script({ history: req.history, step, lastUserText: lastUser?.parts.find((p) => p.text !== undefined)?.text ?? "", system: req.system });
    const parts: Part[] = [];
    const calls: ToolCall[] = [];
    if (out.text) { parts.push({ text: out.text }); yield { type: "text", text: out.text }; }
    for (const c of out.calls ?? []) { parts.push({ functionCall: { name: c.name, args: c.args } }); calls.push({ name: c.name, args: c.args }); }
    yield { type: "done", parts, calls, usage: { inputTokens: 100, outputTokens: 20 } };
  }
}

/** The JSON result of the most recent tool response for `name` in the history (what the model was shown). */
export function lastOutput(history: Turn[], name: string): any {
  for (let i = history.length - 1; i >= 0; i--) {
    for (const p of history[i].parts) {
      if (p.functionResponse?.name === name) return p.functionResponse.response?.output ?? p.functionResponse.response?.error;
    }
  }
  return undefined;
}
