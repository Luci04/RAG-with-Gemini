import { crossEncode } from "./rerank.js"

const CONTENT_FIELD = "content"
// Qdrant reciprocal rank fusion uses k = 2 unless a query overrides it.
const RRF_K = 2

function userFilter(userId) {
  return {
    must: [{ key: "metadata.userId", match: { value: userId } }],
  }
}

function scoringEnabled(field) {
  const scoring = field?.params?.scoring
  return scoring === true || scoring?.type === "bm25"
}

/** Full-text index on the chunk text LangChain already stores in `content`. */
export async function ensureBm25Index(client, collection) {
  const info = await client.getCollection(collection)
  if (scoringEnabled(info.payload_schema?.[CONTENT_FIELD])) return

  await client.createPayloadIndex(collection, {
    field_name: CONTENT_FIELD,
    field_schema: {
      type: "text",
      tokenizer: "word",
      lowercase: true,
      stemmer: { type: "snowball", language: "english" },
      stopwords: "english",
      scoring: true,
    },
    wait: true,
  })
  console.log(`BM25 index ready on ${collection}.${CONTENT_FIELD}`)
}

/**
 * Dense vector search and BM25, merged with reciprocal rank fusion.
 * The user filter is applied to both lists and to the fused result.
 */
export async function hybridSearch(client, collection, { vector, text, userId, k = 4 }) {
  const filter = userFilter(userId)
  const prefetchLimit = Math.max(k * 5, 20)

  const result = await client.query(collection, {
    prefetch: [
      { query: vector, filter, limit: prefetchLimit },
      {
        query: { text },
        using: CONTENT_FIELD,
        filter,
        limit: prefetchLimit,
      },
    ],
    query: { fusion: "rrf" },
    filter,
    limit: k,
    with_payload: [CONTENT_FIELD, "metadata"],
  })

  return (result.points ?? []).map((point) => ({
    pageContent: point.payload?.[CONTENT_FIELD] ?? "",
    metadata: point.payload?.metadata ?? {},
  }))
}

function toHit(point, rank) {
  const metadata = point.payload?.metadata ?? {}
  return {
    rank,
    id: String(point.id),
    score: point.score,
    content: point.payload?.[CONTENT_FIELD] ?? "",
    metadata: {
      type: metadata.type,
      originalname: metadata.originalname,
      filename: metadata.filename,
      source: metadata.source,
      page: metadata.loc?.pageNumber,
    },
  }
}

/**
 * Run vector search and BM25 separately, then rerank with the same
 * reciprocal rank fusion the chat search uses. Returns every stage.
 */
export async function explainSearch(client, collection, { vector, text, userId, k = 4 }) {
  const filter = userFilter(userId)
  const prefetchLimit = Math.max(k * 5, 20)

  const [vectorResult, bm25Result] = await Promise.all([
    client.query(collection, {
      query: vector,
      filter,
      limit: prefetchLimit,
      with_payload: [CONTENT_FIELD, "metadata"],
    }),
    client.query(collection, {
      query: { text },
      using: CONTENT_FIELD,
      filter,
      limit: prefetchLimit,
      with_payload: [CONTENT_FIELD, "metadata"],
    }),
  ])

  const vectorHits = (vectorResult.points ?? []).map((point, index) => toHit(point, index + 1))
  const bm25Hits = (bm25Result.points ?? []).map((point, index) => toHit(point, index + 1))

  const rows = new Map()
  for (const hit of vectorHits) {
    rows.set(hit.id, {
      id: hit.id,
      content: hit.content,
      metadata: hit.metadata,
      vectorRank: hit.rank,
      vectorScore: hit.score,
      bm25Rank: null,
      bm25Score: null,
    })
  }
  for (const hit of bm25Hits) {
    const row = rows.get(hit.id)
    if (row) {
      row.bm25Rank = hit.rank
      row.bm25Score = hit.score
    } else {
      rows.set(hit.id, {
        id: hit.id,
        content: hit.content,
        metadata: hit.metadata,
        vectorRank: null,
        vectorScore: null,
        bm25Rank: hit.rank,
        bm25Score: hit.score,
      })
    }
  }

  const rerank = [...rows.values()]
    .map((row) => {
      // Qdrant treats rank 1 as position 0: 1 / (k + rank - 1).
      const vectorPart = row.vectorRank == null ? 0 : 1 / (RRF_K + row.vectorRank - 1)
      const bm25Part = row.bm25Rank == null ? 0 : 1 / (RRF_K + row.bm25Rank - 1)
      return { ...row, vectorPart, bm25Part, score: vectorPart + bm25Part }
    })
    .sort((a, b) => b.score - a.score)
    .map((row, index) => ({ ...row, rank: index + 1 }))

  const pool = rerank.slice(0, Math.max(k * 5, 20))
  const crossEncoder = (await crossEncode(text, pool, pool.length)).map((doc) => ({
    rank: doc.crossRank,
    id: doc.id,
    content: doc.content,
    metadata: doc.metadata,
    score: doc.crossScore,
    rrfRank: doc.rank,
    vectorRank: doc.vectorRank,
    bm25Rank: doc.bm25Rank,
  }))

  return {
    question: text,
    rrfK: RRF_K,
    model: "BAAI/bge-reranker-v2-m3",
    prefetchLimit,
    vector: vectorHits,
    bm25: bm25Hits,
    rerank,
    crossEncoder,
    final: crossEncoder.slice(0, k),
  }
}
