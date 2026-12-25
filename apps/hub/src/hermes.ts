// Minimal client for the Hermes Agent API server (decision 0001).
// The hub only needs: start a run, follow its events, read the final state.

export type HermesEvent =
  | { event: "tool.started"; tool: string; preview?: string; tool_call_id?: string }
  | { event: "tool.completed"; tool: string; error?: boolean; tool_call_id?: string }
  | { event: "message.delta"; delta: string }
  | { event: "run.completed"; output?: string }
  | { event: "run.failed" | "run.interrupted" | "run.cancelled"; error?: string }
  | { event: "approval.request"; [k: string]: unknown }
  | { event: string; [k: string]: unknown };

export type HermesRun = {
  run_id: string;
  status: string; // started | running | completed | failed | cancelled | ...
  output?: string;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  error?: string;
  /** The conversation this run belongs to; pass it to a later run to continue it. */
  session_id?: string;
};

export type RunOptions = {
  idempotencyKey?: string;
  instructions?: string;
  /** Continue this Hermes session (its memory of the conversation so far). */
  sessionId?: string;
};

export interface Brain {
  startRun(input: string, opts?: RunOptions): Promise<string>;
  /** Resolves when the stream ends; onEvent sees every event in order. */
  followRun(runId: string, onEvent: (e: HermesEvent) => void, signal?: AbortSignal): Promise<void>;
  getRun(runId: string): Promise<HermesRun | null>;
}

export class HermesClient implements Brain {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.apiKey}`, ...extra };
  }

  async startRun(input: string, opts: RunOptions = {}) {
    const res = await fetch(`${this.baseUrl}/v1/runs`, {
      method: "POST",
      headers: this.headers({
        "Content-Type": "application/json",
        ...(opts.idempotencyKey && { "Idempotency-Key": opts.idempotencyKey }),
      }),
      body: JSON.stringify({
        input,
        ...(opts.instructions && { instructions: opts.instructions }),
        ...(opts.sessionId && { session_id: opts.sessionId }),
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { run_id?: string; error?: unknown };
    if (!res.ok || !body.run_id) throw new Error(`hermes POST /v1/runs ${res.status}: ${JSON.stringify(body)}`);
    return body.run_id;
  }

  async followRun(runId: string, onEvent: (e: HermesEvent) => void, signal?: AbortSignal) {
    const res = await fetch(`${this.baseUrl}/v1/runs/${runId}/events`, {
      headers: this.headers(),
      ...(signal && { signal }),
    });
    if (!res.ok || !res.body) throw new Error(`hermes events ${res.status}`);
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(":")) continue; // keepalive
        // Hermes puts the event name inside the JSON (`event` field), not on the SSE line.
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        try {
          onEvent(JSON.parse(data) as HermesEvent);
        } catch {
          // ignore malformed frames
        }
      }
    }
  }

  async getRun(runId: string) {
    const res = await fetch(`${this.baseUrl}/v1/runs/${runId}`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`hermes GET run ${res.status}`);
    return (await res.json()) as HermesRun;
  }
}
