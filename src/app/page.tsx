export default function Home() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-col justify-center gap-8 px-6 py-16">
      <div className="space-y-3">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-emerald-400">
          Margin · Agentic FDE Edition
        </p>
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">
          Cited Second Brain
        </h1>
        <p className="max-w-2xl text-sm leading-6 text-zinc-400">
          Day-1 bootstrap initialized with raw parameterized PostgreSQL + pgvector (768-dim) hybrid
          RRF retrieval, SQL-enforced workspace &amp; access isolation, deterministic pre-LLM
          refusals, and bounded HITL agent guardrails.
        </p>
      </div>

      <section className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
          <h2 className="font-mono text-xs uppercase tracking-wider text-zinc-300">
            Retrieval Engine
          </h2>
          <p className="mt-2 text-xs leading-5 text-zinc-400">
            <code>gemini-embedding-2</code> (768d L2-normalized) + weighted{" "}
            <code>tsvector</code> fused via RRF (k=60) with <code>hnsw.iterative_scan</code>.
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
          <h2 className="font-mono text-xs uppercase tracking-wider text-zinc-300">
            Governance &amp; Safety
          </h2>
          <p className="mt-2 text-xs leading-5 text-zinc-400">
            Fail-closed SQL ACL CTEs, zero-token pre-LLM refusal floor, bounded 4-step agent loop,
            and append-only <code>audit_logs</code>.
          </p>
        </div>
      </section>
    </main>
  );
}
