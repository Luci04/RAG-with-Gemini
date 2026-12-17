const RERANK_URL = process.env.RERANK_URL ?? "http://127.0.0.1:8001/rerank"

function relevance(score) {
  if (score >= 0 && score <= 1) return score
  return 1 / (1 + Math.exp(-score))
}

/**
 * Score each candidate against the question with the local
 * cross-encoder/ms-marco-MiniLM-L-6-v2 Transformers server.
 * Returns the docs sorted by relevance, highest first.
 */
export async function crossEncode(query, docs, k = docs.length) {
  const usable = docs.filter((doc) => (doc.pageContent ?? doc.content ?? "").trim())
  if (!usable.length) return []

  const texts = usable.map((doc) => (doc.pageContent ?? doc.content).slice(0, 2000))
  let response
  try {
    response = await fetch(RERANK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, texts }),
    })
  } catch {
    throw new Error(
      "Reranker is still starting. Wait until http://127.0.0.1:8001/health responds, then search again."
    )
  }

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.detail || data.error || `Reranker failed (${response.status})`)
  }
  if (!Array.isArray(data.scores) || data.scores.length !== texts.length) {
    throw new Error("Reranker returned a score that could not be read")
  }

  return usable
    .map((doc, index) => ({ ...doc, crossScore: relevance(data.scores[index]) }))
    .sort((a, b) => b.crossScore - a.crossScore)
    .slice(0, k)
    .map((doc, index) => ({ ...doc, crossRank: index + 1 }))
}
