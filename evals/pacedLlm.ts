// Keeps an eval run inside the free-tier limits: spaces out the calls and waits when the model is busy.
// It uses ONE model (no fallback), so the numbers describe that model. Waiting is counted and removed from the latency.
import { GeminiLlm, errorStatus } from "../src/agent/llm";
import type { Llm, LlmEvent, LlmRequest } from "../src/agent/llm";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class PacedLlm implements Llm {
  waitedMs = 0;
  dailyQuotaHit = false;
  private last = 0;
  constructor(private inner: Llm, private gapMs: number, private retryWaitMs = 35_000) {}

  private async wait(ms: number) { if (ms > 0) { await sleep(ms); this.waitedMs += ms; } }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    for (let attempt = 0; ; attempt++) {
      await this.wait(this.last + this.gapMs - Date.now());
      this.last = Date.now();
      let shown = false; const t = Date.now();
      try {
        for await (const e of this.inner.stream(req)) { if (e.type === "text") shown = true; yield e; }
        return;
      } catch (e: any) {
        const status = errorStatus(e);
        if (status === 429 && /per ?day/i.test(String(e?.message))) { this.dailyQuotaHit = true; throw e; }
        if (![429, 500, 502, 503, 504].includes(status ?? 0) || attempt >= 3) throw e;
        this.waitedMs += Date.now() - t; // a failed try is an outage, not agent latency; it is reported as a wait
        if (shown) yield { type: "restart" };
        await this.wait(this.retryWaitMs);
      }
    }
  }
}
export const pacedGemini = (key: string, model: string, rpm: number) => new PacedLlm(new GeminiLlm(key, model), Math.ceil(60_000 / rpm));
