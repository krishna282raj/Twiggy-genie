// Thin model layer. The agent only talks to the `Llm` interface, so the model can be swapped (or scripted in tests).
import { GoogleGenAI, ThinkingLevel } from "@google/genai";

export interface Part { text?: string; functionCall?: any; functionResponse?: any; thoughtSignature?: string; thought?: boolean; [k: string]: unknown }
export interface Turn { role: "user" | "model"; parts: Part[] }
export interface ToolDecl { name: string; description?: string; parametersJsonSchema?: unknown }
export interface ToolCall { id?: string; name: string; args: Record<string, unknown> }
export interface Usage { inputTokens: number; outputTokens: number }
export type LlmEvent =
  | { type: "text"; text: string }
  | { type: "restart" } // the text streamed so far for this step is void: the model failed half way and is being retried
  | { type: "done"; parts: Part[]; calls: ToolCall[]; usage: Usage; model?: string };
export interface LlmRequest { system: string; history: Turn[]; tools: ToolDecl[]; signal?: AbortSignal; answerOnly?: boolean /* no tool calls: reply in text now */ }
export interface Llm { stream(req: LlmRequest): AsyncGenerator<LlmEvent> }

export class LlmError extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

/** HTTP-like status of a provider error. Errors in the middle of a stream carry it only inside the message text. */
export function errorStatus(e: any): number | undefined {
  const direct = e?.status ?? e?.code;
  if (typeof direct === "number") return direct;
  const msg = String(e?.message ?? e);
  const m = /"code"\s*:\s*(\d{3})/.exec(msg);
  if (m) return Number(m[1]);
  if (/UNAVAILABLE|overloaded|high demand/i.test(msg)) return 503;
  if (/RESOURCE_EXHAUSTED/i.test(msg)) return 429;
  if (/fetch failed|ECONNRESET|ETIMEDOUT|socket|terminated/i.test(msg)) return 503;
  return undefined;
}

/** A short, human message for the chat window. Never leaks keys or raw provider payloads. */
export function friendlyLlmError(e: unknown): string {
  const status = errorStatus(e);
  const msg = String((e as any)?.message ?? e);
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) return "The AI model is busy right now (rate limit). Please try again in a minute.";
  if (status === 401 || status === 403 || /API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(msg)) return "The Gemini API key was rejected. Check GEMINI_API_KEY on the server.";
  if (status === 404) return "The configured Gemini model was not found. Check GEMINI_MODEL on the server.";
  if (status === 503 || status === 504) return "The AI model is very busy right now. Please send that again in a moment.";
  if (status === 400) return "The AI model rejected the request. Try 'New chat' and ask again.";
  return "The AI model had a problem. Please try again.";
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GeminiLlm implements Llm {
  private ai: GoogleGenAI;
  private models: string[];
  private busyUntil = new Map<string, number>(); // models that just failed are skipped for a while
  /** `fallbacks` may be a comma separated list. Busy (503/429) or missing (404) models move on to the next one. */
  constructor(apiKey: string, model: string, fallbacks?: string, private quickTimeoutMs = 10_000) {
    this.ai = new GoogleGenAI({ apiKey });
    this.models = [model, ...(fallbacks ?? "").split(",").map((m) => m.trim()).filter(Boolean)].filter((m, i, a) => a.indexOf(m) === i);
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    // Plan: every available model gets two quick tries, recently failed ones get one, and if all of that fails
    // the main model gets one last patient try. Quick tries give up if no answer has started in time.
    const now = Date.now();
    const free = this.models.filter((m) => (this.busyUntil.get(m) ?? 0) <= now);
    const busy = this.models.filter((m) => !free.includes(m));
    const plan = [
      ...free.map((model) => ({ model, tries: 2, timeout: this.quickTimeoutMs })),
      ...busy.map((model) => ({ model, tries: 1, timeout: this.quickTimeoutMs })),
      { model: this.models[0], tries: 1, timeout: this.quickTimeoutMs * 4 },
    ];
    let lastErr: any;
    for (const { model, tries, timeout } of plan) {
      let status: number | undefined;
      for (let i = 0; i < tries; i++) {
        let started = false;
        const t = Date.now();
        try {
          yield* this.once(model, req, timeout, () => { started = true; });
          this.busyUntil.delete(model);
          console.log(`gemini: ${model} answered in ${Date.now() - t}ms`);
          return;
        } catch (e: any) {
          lastErr = e; status = errorStatus(e);
          if (req.signal?.aborted) throw e;
          if (status !== 404 && !RETRYABLE.has(status!)) throw e; // 400/401/403: retrying cannot help
          console.warn(`gemini: ${model} failed (${status === 504 ? "too slow" : status}) after ${Date.now() - t}ms`);
          if (started) yield { type: "restart" };           // half an answer was shown: take it back before trying again
          if (status === 404 || status === 429) break;      // missing, or out of quota: go to the next model at once
          if (i < tries - 1) await sleep(500);
        }
      }
      this.busyUntil.set(model, Date.now() + (status === 404 ? 60 : 2) * 60_000);
    }
    throw lastErr;
  }

  private async *once(model: string, req: LlmRequest, timeoutMs: number, onStart: () => void): AsyncGenerator<LlmEvent> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    if (req.signal?.aborted) ac.abort();
    // Rejects if nothing arrives in time, both before the first chunk and between chunks.
    const timed = async <T>(p: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new LlmError("Gemini took too long", 504)), timeoutMs); })]);
      } finally { clearTimeout(timer); }
    };
    try {
      const res = await timed(this.ai.models.generateContentStream({
        model,
        contents: req.history as any,
        config: {
          systemInstruction: req.system,
          tools: req.tools.length ? [{ functionDeclarations: req.tools as any }] : undefined,
          ...(req.answerOnly && req.tools.length ? { toolConfig: { functionCallingConfig: { mode: "NONE" } } } : {}),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }, // fast replies; no sampling params (deprecated on this model family)
          abortSignal: ac.signal,
        } as any,
      }));
      const parts: Part[] = [];
      const calls: ToolCall[] = [];
      let usage: Usage = { inputTokens: 0, outputTokens: 0 };
      const it = res[Symbol.asyncIterator]();
      for (;;) {
        const { value: chunk, done } = await timed(it.next());
        if (done) break;
        if (chunk.usageMetadata) {
          usage = { inputTokens: chunk.usageMetadata.promptTokenCount ?? 0, outputTokens: (chunk.usageMetadata.candidatesTokenCount ?? 0) + (chunk.usageMetadata.thoughtsTokenCount ?? 0) };
        }
        for (const p of (chunk.candidates?.[0]?.content?.parts ?? []) as Part[]) {
          parts.push(p); // kept verbatim: thought signatures must be replayed on the next request
          if (p.functionCall) calls.push({ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args ?? {} });
          else if (p.text && !p.thought) { onStart(); yield { type: "text", text: p.text }; }
        }
      }
      yield { type: "done", parts, calls, usage, model };
    } catch (e) {
      ac.abort(); // stop the slow request in the background
      throw e;
    } finally { req.signal?.removeEventListener("abort", onAbort); }
  }
}

export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_FALLBACKS = "gemini-3.1-flash-lite,gemini-4-hydrogen,gemini-helium";
