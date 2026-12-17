import { randomUUID } from "crypto"
import { Redis } from "ioredis"

const TTL_SECONDS = Number(process.env.SEMANTIC_CACHE_TTL ?? 60 * 60 * 24 * 7)
const MAX_ENTRIES = Number(process.env.SEMANTIC_CACHE_MAX ?? 200)
const THRESHOLD = Number(process.env.SEMANTIC_CACHE_THRESHOLD ?? 0.92)

const redis = new Redis({
  host: process.env.REDIS_HOST ?? "localhost",
  port: Number(process.env.REDIS_PORT ?? 6379),
  lazyConnect: true,
  connectTimeout: 2000,
  commandTimeout: 1500,
  maxRetriesPerRequest: 1,
})

redis.on("error", (err) => {
  console.error("[semantic-cache] redis", err.message)
})

let connecting = null
async function ensureRedis() {
  if (redis.status === "ready") return
  if (!connecting) {
    connecting = redis.connect().finally(() => {
      connecting = null
    })
  }
  await connecting
}

function indexKey(userId, scope) {
  return `semcache:idx:${scope}:${userId}`
}

function entryKey(id) {
  return `semcache:entry:${id}`
}

function encodeVector(vector) {
  const buffer = Buffer.alloc(vector.length * 4)
  for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(vector[i], i * 4)
  return buffer.toString("base64")
}

function decodeVector(value) {
  const buffer = Buffer.from(value, "base64")
  const vector = new Array(buffer.length / 4)
  for (let i = 0; i < vector.length; i++) vector[i] = buffer.readFloatLE(i * 4)
  return vector
}

function cosine(left, right) {
  const length = Math.min(left.length, right.length)
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let i = 0; i < length; i++) {
    dot += left[i] * right[i]
    leftNorm += left[i] * left[i]
    rightNorm += right[i] * right[i]
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

async function lookup({ userId, scope, vector }) {
  try {
    await ensureRedis()
    const index = indexKey(userId, scope)
    const ids = await redis.zrange(index, 0, -1)
    if (ids.length === 0) return null

    const pipe = redis.pipeline()
    for (const id of ids) pipe.hmget(entryKey(id), "question", "answer", "embedding", "payload")
    const rows = await pipe.exec()

    let best = null
    const missing = []
    rows.forEach((row, index) => {
      const [err, fields] = row
      if (err || !fields?.[2] || !fields?.[3]) {
        missing.push(ids[index])
        return
      }
      const embedding = decodeVector(fields[2])
      if (embedding.length !== vector.length) return
      const similarity = cosine(vector, embedding)
      if (!best || similarity > best.similarity) {
        best = {
          question: fields[0],
          answer: fields[1],
          similarity,
          payload: JSON.parse(fields[3]),
        }
      }
    })

    if (missing.length > 0) {
      redis.zrem(index, ...missing).catch(() => {})
    }
    if (!best || best.similarity < THRESHOLD) return null
    return best
  } catch (err) {
    console.error("[semantic-cache] lookup failed", err.message)
    return null
  }
}

async function store({ userId, scope, question, answer, vector, payload }) {
  if (!answer || !vector?.length) return
  try {
    await ensureRedis()
    const id = randomUUID()
    const index = indexKey(userId, scope)
    const now = Date.now()
    await redis
      .multi()
      .hset(entryKey(id), {
        question,
        answer,
        embedding: encodeVector(vector),
        payload: JSON.stringify(payload),
        createdAt: String(now),
      })
      .expire(entryKey(id), TTL_SECONDS)
      .zadd(index, now, id)
      .expire(index, TTL_SECONDS)
      .exec()

    const size = await redis.zcard(index)
    if (size > MAX_ENTRIES) {
      const oldIds = await redis.zrange(index, 0, size - MAX_ENTRIES - 1)
      if (oldIds.length > 0) {
        await redis.zrem(index, ...oldIds)
        await redis.del(...oldIds.map(entryKey))
      }
    }
  } catch (err) {
    console.error("[semantic-cache] store failed", err.message)
  }
}

async function drop(userId, scope) {
  const index = indexKey(userId, scope)
  const ids = await redis.zrange(index, 0, -1)
  const keys = ids.map(entryKey)
  keys.push(index)
  await redis.del(...keys)
}

async function invalidateUser(userId) {
  try {
    await ensureRedis()
    await Promise.all([
      drop(userId, "search"),
      drop(userId, "explain"),
      drop("public", "extension"),
    ])
  } catch (err) {
    console.error("[semantic-cache] invalidate failed", err.message)
  }
}

export const semanticCache = { lookup, store, invalidateUser, threshold: THRESHOLD }
