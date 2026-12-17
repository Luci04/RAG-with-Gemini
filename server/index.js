import "./load-env.js"
import express from "express"
import cors from "cors"
import fs from "fs"
import multer from "multer"
import path from "path"
import { Queue } from "bullmq"
import { clerkMiddleware, getAuth } from "@clerk/express"
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai"
import { GoogleGenerativeAI, TaskType } from "@google/generative-ai"
import { QdrantVectorStore } from "@langchain/qdrant"
import { connectDB } from "./db.js"
import chatsRouter from "./routes/chats.js"
import { ensureBm25Index, explainSearch, hybridSearch } from "./bm25.js"
import { crossEncode } from "./rerank.js"
import { semanticCache } from "./semantic-cache.js"

await connectDB()

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY)
const QDRANT_URL = process.env.QDRANT_URL ?? "http://localhost:6333"
const COLLECTION = "pdf-docs"

const app = express()
const pdfQueue = new Queue("pdf-processing", {
  connection: {
    host: process.env.REDIS_HOST ?? "localhost",
    port: Number(process.env.REDIS_PORT ?? 6379),
  },
})

const embeddings = new GoogleGenerativeAIEmbeddings({
  apiKey: process.env.GOOGLE_API_KEY,
  model: "gemini-embedding-001",
  taskType: TaskType.RETRIEVAL_QUERY,
})

const vectorStore = new QdrantVectorStore(embeddings, {
  url: QDRANT_URL,
  collectionName: COLLECTION,
})
const existing = await vectorStore.client.getCollections()
const collectionReady = (existing.collections ?? []).some((collection) => collection.name === COLLECTION)
if (!collectionReady) {
  const probe = await embeddings.embedQuery("dimension probe")
  await vectorStore.client.createCollection(COLLECTION, {
    vectors: { size: probe.length, distance: "Cosine" },
  })
  console.log(`Created Qdrant collection ${COLLECTION} (${probe.length} dimensions)`)
}

await ensureBm25Index(vectorStore.client, COLLECTION)

function makeStorage(subdir) {
  return multer.diskStorage({
    destination: (req, file, cb) => {
      const userId = req.authUserId || "anonymous"
      const dir = path.join("uploads", subdir, userId)
      fs.mkdirSync(dir, { recursive: true })
      cb(null, dir)
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname)
      const base = path.basename(file.originalname, ext)
      cb(null, `${base}-${Date.now()}${ext}`)
    },
  })
}

const uploadPdf = multer({
  storage: makeStorage("pdf"),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") cb(null, true)
    else cb(new Error("Only PDF files are allowed"))
  },
})

const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"])
const uploadImage = multer({
  storage: makeStorage("images"),
  fileFilter: (_req, file, cb) => {
    if (IMAGE_MIME.has(file.mimetype)) cb(null, true)
    else cb(new Error("Only image files (png, jpg, webp, gif) are allowed"))
  },
  limits: { fileSize: 10 * 1024 * 1024 },
})

const appCors = cors({
  origin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000",
  credentials: true,
  allowedHeaders: ["Authorization", "Content-Type"],
})
const extensionCors = cors({
  origin: true,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type"],
})
app.use((req, res, next) => {
  if (req.path.startsWith("/extension")) return extensionCors(req, res, next)
  return appCors(req, res, next)
})
app.use(express.json())
app.use(express.urlencoded({ extended: true }))
app.use(clerkMiddleware())

function requireUser(req, res, next) {
  const { userId } = getAuth(req)
  if (!userId) {
    return res.status(401).json({ error: "Unauthorized — sign in and send a Bearer token" })
  }
  req.authUserId = userId
  next()
}

function assertOwnedUpload(userId, rawPath, roots) {
  const absolute = path.resolve(rawPath)
  for (const root of roots) {
    const uploadsRoot = path.resolve(root)
    if (!absolute.startsWith(uploadsRoot + path.sep) && absolute !== uploadsRoot) continue

    const relative = path.relative(uploadsRoot, absolute)
    const topFolder = relative.split(path.sep)[0]
    const isUserScoped = topFolder === userId
    const isLegacyFlat = !relative.includes(path.sep)
    if (isUserScoped || isLegacyFlat) {
      return absolute
    }
  }
  return null
}

async function searchUserDocs(query, userId, k = 4, vector) {
  // Strict tenant isolation: only chunks tagged with this userId.
  // Vector and BM25 find candidates. RRF merges them. The cross-encoder
  // reads the question with each candidate and keeps the best k.
  const queryVector = vector ?? (await embeddings.embedQuery(query))
  const candidates = await hybridSearch(vectorStore.client, COLLECTION, {
    vector: queryVector,
    text: query,
    userId,
    k,
  })
  const ranked = await crossEncode(query, candidates, candidates.length)
  const docs = ranked.filter((doc) => doc.crossScore > 0).slice(0, k)

  if (docs.length > 0) return { docs, mode: "hybrid+rerank" }
  return { docs: [], mode: "none" }
}

app.get("/", (req, res) => {
  res.send("Hello World")
})

app.use("/chats", chatsRouter)

function buildRagPrompt(query, docs) {
  const context = docs
    .map((d, i) => {
      const kind = d.metadata?.type === "image" ? "Image OCR" : "PDF"
      const name = d.metadata?.originalname || d.metadata?.filename || "document"
      const excerpt = (d.pageContent || "").slice(0, 500)
      return `[${i + 1}] (${kind}: ${name})\n${excerpt}`
    })
    .join("\n\n")

  return `You are a helpful assistant. Answer the question using the documents below (PDF text and/or OCR text from images).
Prefer information from the documents. If the documents are unrelated to the question, say "I don't know".
When an answer comes from an image, mention that it was found in an image.

Documents:
${context}

Question: ${query}

Answer:`
}

function mapSources(docs) {
  return docs.map((d) => ({
    content: d.pageContent,
    metadata: d.metadata,
  }))
}

const LLM_MODEL = "gemini-3.5-flash-lite"

function cacheMeta(hit, match) {
  if (!hit) return { hit: false }
  return {
    hit: true,
    similarity: match.similarity,
    matchedQuestion: match.question,
  }
}

function since(started) {
  return Math.round(performance.now() - started)
}

async function explainAndAnswer({ query, userId, useCrossEncoder = true }) {
  const started = performance.now()
  const owner = userId || "public"
  const scope = userId ? "explain" : "extension"
  let mark = performance.now()
  const vector = await embeddings.embedQuery(query)
  const embedMs = since(mark)

  mark = performance.now()
  const match = await semanticCache.lookup({ userId: owner, scope, vector })
  const cacheLookupMs = since(mark)
  if (match) {
    console.log(
      `[semantic-cache] hit scope=${scope} similarity=${match.similarity.toFixed(3)} q="${query}" matched="${match.question}"`
    )
    const stages = match.payload.stageTimings ?? {}
    return {
      ...match.payload,
      cache: cacheMeta(true, match),
      timings: {
        embedMs,
        cacheLookupMs,
        vectorMs: stages.vectorMs ?? null,
        bm25Ms: stages.bm25Ms ?? null,
        rrfMs: stages.rrfMs ?? null,
        rerankMs: stages.rerankMs ?? null,
        geminiMs: stages.geminiMs ?? null,
        cacheStoreMs: null,
        totalMs: since(started),
        servedFromCache: true,
      },
    }
  }

  const explanation = await explainSearch(vectorStore.client, COLLECTION, {
    vector,
    text: query,
    userId,
    k: 4,
    useCrossEncoder,
  })
  const { timings: searchTimings, ...stages } = explanation
  const docs = stages.final.map((hit) => ({
    pageContent: hit.content,
    metadata: hit.metadata,
  }))

  let answer
  let geminiMs = 0
  if (docs.length === 0) {
    answer = stages.crossEncoder.length
      ? "No chunk scored above 0, so nothing was sent to Gemini."
      : userId
        ? "I couldn't find any indexed documents for your account. Please upload a PDF or image and wait for processing to finish, then try again."
        : "I couldn't find any indexed documents."
  } else {
    const model = genAI.getGenerativeModel({
      model: LLM_MODEL,
      generationConfig: { maxOutputTokens: 256, temperature: 0 },
    })
    mark = performance.now()
    const result = await model.generateContent(buildRagPrompt(query, docs))
    geminiMs = since(mark)
    answer = result.response.text()
  }

  const stageTimings = { embedMs, ...searchTimings, geminiMs }
  const payload = { ...stages, llm: LLM_MODEL, answer, stageTimings }
  mark = performance.now()
  await semanticCache.store({
    userId: owner,
    scope,
    question: query,
    answer,
    vector,
    payload,
  })
  const cacheStoreMs = since(mark)
  return {
    ...payload,
    cache: cacheMeta(false),
    timings: {
      ...stageTimings,
      cacheLookupMs,
      cacheStoreMs,
      totalMs: since(started),
      servedFromCache: false,
    },
  }
}

async function extensionSearch(req, res) {
  try {
    const query = String(req.query.q || req.body?.q || req.body?.query || "").trim()
    if (!query) {
      return res.status(400).json({ error: "Missing query. Send ?q= or JSON { \"q\": \"...\" }." })
    }

    const started = Date.now()
    const explanation = await explainAndAnswer({ query, useCrossEncoder: false })
    console.log(
      `[extension] ${Date.now() - started}ms cache=${explanation.cache?.hit ? "hit" : "miss"} vector=${explanation.vector.length} bm25=${explanation.bm25.length} final=${explanation.final.length} q="${query}"`
    )
    res.json(explanation)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
}

app.get("/extension/search", extensionSearch)
app.post("/extension/search", extensionSearch)

app.get("/explain", requireUser, async (req, res) => {
  try {
    const { userId } = getAuth(req)
    const query = String(req.query.q || "").trim()
    if (!query) {
      return res.status(400).json({ error: "Missing query parameter q" })
    }

    const explanation = await explainAndAnswer({ query, userId })

    console.log(
      `[explain] user=${userId} cache=${explanation.cache?.hit ? "hit" : "miss"} vector=${explanation.vector.length} bm25=${explanation.bm25.length} final=${explanation.final.length} q="${query}"`
    )
    res.json(explanation)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

app.get("/search", requireUser, async (req, res) => {
  try {
    const { userId } = getAuth(req)
    const query = String(req.query.q || "").trim()
    if (!query) {
      return res.status(400).json({ error: "Missing query parameter q" })
    }

    const vector = await embeddings.embedQuery(query)
    const match = await semanticCache.lookup({ userId, scope: "search", vector })
    if (match) {
      console.log(
        `[semantic-cache] hit scope=search similarity=${match.similarity.toFixed(3)} q="${query}" matched="${match.question}"`
      )
      return res.json({ ...match.payload, cache: cacheMeta(true, match) })
    }

    const { docs, mode } = await searchUserDocs(query, userId, 4, vector)
    console.log(`[search] user=${userId} cache=miss mode=${mode} hits=${docs.length} q="${query}"`)

    const answer =
      docs.length === 0
        ? "I couldn't find any indexed documents for your account. Please upload a PDF or image and wait for processing to finish, then try again."
        : (
            await genAI
              .getGenerativeModel({
                model: LLM_MODEL,
                generationConfig: { maxOutputTokens: 256, temperature: 0 },
              })
              .generateContent(buildRagPrompt(query, docs))
          ).response.text()

    const payload = {
      answer,
      userId,
      retrievalMode: mode,
      sources: mapSources(docs),
    }
    await semanticCache.store({
      userId,
      scope: "search",
      question: query,
      answer,
      vector,
      payload,
    })
    res.json({ ...payload, cache: cacheMeta(false) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

app.post("/upload/pdf", requireUser, (req, res) => {
  uploadPdf.single("file")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message })
    const userId = req.authUserId
    if (!req.file) return res.status(400).json({ error: "No file uploaded" })

    const job = await pdfQueue.add("process-pdf", {
      type: "pdf",
      userId,
      filename: req.file.filename,
      originalname: req.file.originalname,
      path: req.file.path,
      source: req.file.destination,
      mimeType: req.file.mimetype,
    })

    await semanticCache.invalidateUser(userId)
    res.json({ message: "PDF uploaded", jobId: job.id, userId, path: req.file.path, type: "pdf" })
  })
})

app.post("/upload/image", requireUser, (req, res) => {
  uploadImage.single("image")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message })
    const userId = req.authUserId
    if (!req.file) return res.status(400).json({ error: "No image uploaded" })

    const job = await pdfQueue.add("process-image", {
      type: "image",
      userId,
      filename: req.file.filename,
      originalname: req.file.originalname,
      path: req.file.path,
      source: req.file.destination,
      mimeType: req.file.mimetype,
    })

    await semanticCache.invalidateUser(userId)
    res.json({
      message: "Image uploaded — OCR + embedding queued",
      jobId: job.id,
      userId,
      path: req.file.path,
      type: "image",
    })
  })
})

/** Authenticated file open for PDF / image citations */
app.get("/files", requireUser, async (req, res) => {
  try {
    const userId = req.authUserId
    const rawPath = String(req.query.path || "").trim()
    if (!rawPath) {
      return res.status(400).json({ error: "Missing path query param" })
    }

    const absolute = assertOwnedUpload(userId, rawPath, ["uploads/pdf", "uploads/images"])
    if (!absolute) {
      return res.status(403).json({ error: "You do not have access to this file" })
    }
    if (!fs.existsSync(absolute)) {
      return res.status(404).json({ error: "File not found on disk — re-upload it" })
    }

    const ext = path.extname(absolute).toLowerCase()
    const type =
      ext === ".pdf"
        ? "application/pdf"
        : ext === ".png"
          ? "image/png"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/jpeg"

    res.setHeader("Content-Type", type)
    res.setHeader("Content-Disposition", `inline; filename="${path.basename(absolute)}"`)
    fs.createReadStream(absolute).pipe(res)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

// Back-compat alias used by older citation links
app.get("/files/pdf", requireUser, (req, res) => {
  res.redirect(307, `/files?path=${encodeURIComponent(String(req.query.path || ""))}`)
})

const port = Number(process.env.PORT ?? 8000)
app.listen(port, "0.0.0.0", () => {
  console.log(`Server is running on port ${port}`)
})
