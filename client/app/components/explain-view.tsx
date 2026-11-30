"use client"

import { FormEvent, useEffect, useState } from "react"
import { useAuth } from "@clerk/nextjs"
import { useRouter, useSearchParams } from "next/navigation"
import { Loader2, Search } from "lucide-react"
import { CrossEncoderHit, explainQuery, ExplainHit, ExplainResult, ExplainRow } from "../lib/api"

function sourceName(metadata: ExplainHit["metadata"]) {
  const name = metadata.originalname || metadata.filename || "document"
  const kind = metadata.type === "image" ? "Image" : "PDF"
  const page = metadata.page ? ` · p.${metadata.page}` : ""
  return `${kind} · ${name}${page}`
}

function score(value: number | null, digits = 4) {
  if (value == null) return "—"
  return value.toFixed(digits)
}

function HitList({
  title,
  subtitle,
  hits,
  tone,
}: {
  title: string
  subtitle: string
  hits: ExplainHit[]
  tone: "vector" | "bm25"
}) {
  const badge =
    tone === "vector"
      ? "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200"
      : "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"

  return (
    <section className="flex min-h-0 flex-col rounded-2xl border border-gray-200 dark:border-gray-800">
      <header className="border-b border-gray-200 px-4 py-3 dark:border-gray-800">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{subtitle}</p>
      </header>
      <ol className="flex flex-col gap-3 overflow-y-auto p-4">
        {hits.length === 0 && (
          <li className="text-sm text-gray-400">No chunks matched this search.</li>
        )}
        {hits.map((hit) => (
          <li key={hit.id} className="rounded-xl bg-gray-50 p-3 dark:bg-gray-900">
            <div className="flex items-center justify-between gap-3">
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge}`}>
                Rank {hit.rank}
              </span>
              <span className="font-mono text-xs text-gray-500">{score(hit.score, 3)}</span>
            </div>
            <p className="mt-2 text-xs text-gray-500">{sourceName(hit.metadata)}</p>
            <p className="mt-2 line-clamp-4 text-sm leading-relaxed">{hit.content}</p>
          </li>
        ))}
      </ol>
    </section>
  )
}

function FinalCard({ row }: { row: CrossEncoderHit }) {
  return (
    <li className="rounded-2xl border border-gray-200 p-4 dark:border-gray-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold">#{row.rank}</span>
        <span className="text-xs text-gray-500">{sourceName(row.metadata)}</span>
      </div>
      <p className="mt-2 text-xs text-gray-500">
        Cross-encoder score {score(row.score, 3)} · came from RRF place {row.rrfRank ?? "—"}
      </p>
      <p className="mt-3 text-sm leading-relaxed">{row.content}</p>
    </li>
  )
}

function RerankTable({ rows, rrfK }: { rows: ExplainRow[]; rrfK: number }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-gray-200 dark:border-gray-800">
      <header className="border-b border-gray-200 px-4 py-3 dark:border-gray-800">
        <h2 className="text-sm font-semibold">RRF</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Rank 1 adds <span className="font-mono">1 / {rrfK}</span>, rank 2 adds{" "}
          <span className="font-mono">1 / {rrfK + 1}</span>. The formula is{" "}
          <span className="font-mono">1 / ({rrfK} + rank - 1)</span>. A chunk missing from a list
          adds 0 for that part. The two parts are added.
        </p>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead className="text-xs text-gray-500 dark:text-gray-400">
            <tr className="border-b border-gray-200 dark:border-gray-800">
              <th className="px-4 py-2 font-medium">Place</th>
              <th className="px-4 py-2 font-medium">Chunk</th>
              <th className="px-4 py-2 font-medium">Vector rank</th>
              <th className="px-4 py-2 font-medium">BM25 rank</th>
              <th className="px-4 py-2 font-medium">Vector part</th>
              <th className="px-4 py-2 font-medium">BM25 part</th>
              <th className="px-4 py-2 font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-gray-100 align-top dark:border-gray-900">
                <td className="px-4 py-3 font-medium">{row.rank}</td>
                <td className="max-w-sm px-4 py-3">
                  <p className="text-xs text-gray-500">{sourceName(row.metadata)}</p>
                  <p className="mt-1 line-clamp-2">{row.content}</p>
                </td>
                <td className="px-4 py-3 font-mono text-xs">{row.vectorRank ?? "—"}</td>
                <td className="px-4 py-3 font-mono text-xs">{row.bm25Rank ?? "—"}</td>
                <td className="px-4 py-3 font-mono text-xs">{score(row.vectorPart)}</td>
                <td className="px-4 py-3 font-mono text-xs">{score(row.bm25Part)}</td>
                <td className="px-4 py-3 font-mono text-xs font-semibold">{score(row.score)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export function ExplainView() {
  const { getToken } = useAuth()
  const router = useRouter()
  const searchParams = useSearchParams()
  const question = (searchParams.get("q") || "").trim()
  const [draft, setDraft] = useState(question)
  const [result, setResult] = useState<ExplainResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setDraft(question)
  }, [question])

  useEffect(() => {
    if (!question) {
      setResult(null)
      setError(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)

    ;(async () => {
      try {
        const token = await getToken()
        if (!token) throw new Error("Not signed in")
        const data = await explainQuery(token, question)
        if (!cancelled) setResult(data)
      } catch (err) {
        if (!cancelled) {
          setResult(null)
          setError(err instanceof Error ? err.message : "Explain failed")
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [question, getToken])

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    const next = draft.trim()
    if (!next) return
    router.push(`/explain?q=${encodeURIComponent(next)}`)
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">How this search ranks</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            The question comes from the <span className="font-mono">q</span> URL parameter. Vector
            search and BM25 each return a list, reciprocal rank fusion merges them, then the
            cross-encoder picks the chunks sent to Gemini.
          </p>
        </div>

        <form onSubmit={onSubmit} className="flex gap-2">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Ask a question, for example: return window"
            className="h-11 flex-1 rounded-full border border-gray-300 bg-transparent px-4 text-sm outline-none focus:border-gray-500 dark:border-gray-700"
          />
          <button
            type="submit"
            className="inline-flex h-11 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-medium text-white dark:bg-gray-100 dark:text-gray-900"
          >
            <Search className="h-4 w-4" />
            Explain
          </button>
        </form>

        {!question && (
          <p className="text-sm text-gray-400">
            Open <span className="font-mono">/explain?q=your+question</span> or type a question
            above.
          </p>
        )}

        {loading && (
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" />
            Running vector search, BM25, and the local reranker…
          </div>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        {result && !loading && (
          <>
            <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
              <HitList
                title="Vector search"
                subtitle="Closest chunks by meaning. The score is cosine similarity."
                hits={result.vector}
                tone="vector"
              />
              <HitList
                title="BM25"
                subtitle="Closest chunks by the words in the question. The score is the BM25 weight."
                hits={result.bm25}
                tone="bm25"
              />
            </div>

            <RerankTable rows={result.rerank} rrfK={result.rrfK} />

            <section className="overflow-hidden rounded-2xl border border-gray-200 dark:border-gray-800">
              <header className="border-b border-gray-200 px-4 py-3 dark:border-gray-800">
                <h2 className="text-sm font-semibold">Local reranker</h2>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {result.model ?? "BAAI/bge-reranker-v2-m3"} is running on this machine. It reads
                  the question with each RRF candidate and assigns a relevance score. Higher is a
                  better answer.
                </p>
              </header>
              <ol className="flex flex-col gap-3 p-4">
                {(result.crossEncoder ?? []).length === 0 && (
                  <li className="text-sm text-gray-400">The reranker returned no chunks.</li>
                )}
                {(result.crossEncoder ?? []).map((row) => (
                  <li key={row.id} className="rounded-xl bg-gray-50 p-3 dark:bg-gray-900">
                    <div className="flex items-center justify-between gap-3">
                      <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                        Rank {row.rank}
                      </span>
                      <span className="font-mono text-xs text-gray-500">{score(row.score, 3)}</span>
                    </div>
                    <p className="mt-2 text-xs text-gray-500">
                      Was RRF place {row.rrfRank ?? "—"} · vector {row.vectorRank ?? "—"} · BM25{" "}
                      {row.bm25Rank ?? "—"}
                    </p>
                    <p className="mt-2 line-clamp-4 text-sm leading-relaxed">{row.content}</p>
                  </li>
                ))}
              </ol>
            </section>

            <section>
              <h2 className="text-sm font-semibold">Final result</h2>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                The first {result.final.length} chunks after the cross-encoder. These are the chunks
                the chat sends to Gemini.
              </p>
              <ol className="mt-3 grid gap-3">
                {result.final.length === 0 && (
                  <li className="text-sm text-gray-400">Nothing was retrieved for this question.</li>
                )}
                {result.final.map((row) => (
                  <FinalCard key={row.id} row={row} />
                ))}
              </ol>
            </section>
          </>
        )}
      </div>
    </div>
  )
}
