# RAG with Gemini

Chat with your **PDFs** and **images** using Retrieval-Augmented Generation (RAG).

Upload a document → text is extracted (PDF parse or image OCR) → chunked → embedded with **Gemini** → stored in **Qdrant**. A question is matched by meaning and by words, then a local reranker picks the chunks **Gemini** answers from. Auth is handled by **Clerk**, chats are saved in **MongoDB**, and heavy work runs in the background via **BullMQ + Valkey/Redis**.

---

## Features

- Clerk sign-in / sign-up (app is gated until authenticated)
- PDF upload + image upload (OCR via Tesseract.js)
- Async processing queue (BullMQ)
- Gemini embeddings (`gemini-embedding-001`) + Gemini answers
- Hybrid retrieval: vector search + BM25, merged with reciprocal rank fusion
- Local cross-encoder reranker (`BAAI/bge-reranker-v2-m3` via Transformers)
- Explain page at `/explain?q=` that shows each retrieval stage
- Per-user isolation (`userId` on vectors and uploads)
- Chat history in MongoDB
- Share chats as **read-only** (`isReadable`)
- Source citations (open PDF at page / open image)
- Drag-and-drop upload with progress bar
- Voice input (browser speech recognition)

---

## Architecture

```text
┌─────────────┐     Bearer token      ┌──────────────────┐
│  Next.js    │ ───────────────────►  │  Express API     │
│  (client)   │                       │  :8000           │
│  Clerk UI   │                       │  /upload /search │
└─────────────┘                       │  /explain /chats │
                                      └────────┬─────────┘
                    │ enqueue upload          │ search
                    ▼                         ▼
           ┌──────────────────┐     ┌──────────────────┐
           │  BullMQ worker   │     │  Local reranker  │
           │  PDF load / OCR  │     │  :8001           │
           │  chunk + embed   │     └──────────────────┘
           └────────┬─────────┘
                    │
     ┌──────────────┼──────────────┐
     ▼              ▼              ▼
Valkey/Redis     Qdrant         MongoDB
(queue :6379)    (vectors +     (chats)
                  BM25 :6333)
```

### Request flow (ask a question)

1. Client sends `GET /search?q=...` with Clerk `Authorization: Bearer <token>`
2. API verifies the token and gets `userId`
3. The question is embedded and searched in Qdrant **only for that user’s chunks**
4. BM25 ranks the same chunks by the words in the question
5. Reciprocal rank fusion merges the two lists into about 20 candidates
6. The local reranker scores each candidate against the question and keeps the top 4
7. Those chunks are sent to Gemini as context
8. Answer + sources are returned; client can save them to a chat in MongoDB

`GET /explain?q=` returns every stage (vector hits, BM25 hits, fusion, reranker scores, and the final 4) for the signed-in user. The page is separate from chat.

### Upload flow

1. Client uploads PDF → `POST /upload/pdf` or image → `POST /upload/image`
2. File is stored under `server/uploads/{pdf|images}/<userId>/`
3. A BullMQ job is queued
4. Worker extracts text → splits into chunks → embeds → writes to Qdrant with `metadata.userId`

---

## Project structure

```text
.
├── docker-compose.yml      # Valkey (Redis) + Qdrant
├── bge-reranker/           # Local cross-encoder (Transformers)
│   ├── app.py
│   └── run.sh
├── client/                 # Next.js frontend (Clerk + chat UI)
│   ├── app/
│   │   ├── explain/        # Retrieval preview page
│   │   ├── components/     # Chat, history, file upload
│   │   └── lib/api.ts      # API helpers
│   └── middleware.ts       # Clerk middleware
└── server/                 # Express API + BullMQ worker
    ├── index.js            # HTTP API
    ├── bm25.js             # BM25 index + hybrid query
    ├── rerank.js           # Calls the local reranker
    ├── worker.js           # PDF / image indexing worker
    ├── db.js               # MongoDB connection
    ├── models/Chat.js
    ├── routes/chats.js
    └── uploads/            # Local files (gitignored)
```

---

## Prerequisites

- **Node.js** 20+ (22 recommended)
- **Python** 3.12 (for the local reranker)
- **Docker Desktop** (for Valkey + Qdrant)
- Accounts / keys:
  - [Clerk](https://clerk.com) (publishable + secret keys)
  - [Google AI Studio](https://aistudio.google.com/apikey) (`GOOGLE_API_KEY` for Gemini)
  - [MongoDB Atlas](https://www.mongodb.com/atlas) (or local MongoDB)

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/Luci04/RAG-with-Gemini.git
cd RAG-with-Gemini

cd client && npm install && cd ..
cd server && npm install && cd ..
```

### 2. Start infrastructure

From the repo root:

```bash
docker compose up -d
```

This starts:

| Service | Port | Purpose          |
|---------|------|------------------|
| Valkey  | 6379 | BullMQ broker    |
| Qdrant  | 6333 | Vector database  |

### 3. Configure environment

**`client/.env`**

```env
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
CLERK_SECRET_KEY=sk_test_...
NEXT_PUBLIC_API_URL=http://localhost:8000
```

**`server/.env`**

```env
GOOGLE_API_KEY=your_google_ai_studio_key
CLERK_PUBLISHABLE_KEY=pk_test_...   # same Clerk app as client
CLERK_SECRET_KEY=sk_test_...
MONGODB_URI=mongodb+srv://USER:PASS@cluster.mongodb.net/chat-with-pdf?retryWrites=true&w=majority
QDRANT_URL=http://localhost:6333
CLIENT_ORIGIN=http://localhost:3000
```

> Never commit `.env` files. They are gitignored.

### 4. Start the local reranker

Homebrew Python on macOS can fail to create a virtualenv because it loads the system `libexpat`. `run.sh` points Python at Homebrew’s library before it starts.

```bash
cd bge-reranker
export DYLD_LIBRARY_PATH="/opt/homebrew/opt/expat/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
/opt/homebrew/bin/python3.12 -m venv venv --without-pip
./venv/bin/python -m ensurepip --upgrade
./venv/bin/python -m pip install -r requirements.txt
./run.sh
# → http://127.0.0.1:8001
```

The first start downloads `BAAI/bge-reranker-v2-m3`. Later starts load it from the Hugging Face cache. Chat and `/explain` both call this server.

### 5. Run the apps (3 terminals)

**Terminal A — API**

```bash
cd server
npm run dev
# → http://localhost:8000
```

**Terminal B — Worker** (required for indexing uploads)

```bash
cd server
npm run worker
```

**Terminal C — Frontend**

```bash
cd client
npm run dev
# → http://localhost:3000
```

### 6. Use the app

1. Open [http://localhost:3000](http://localhost:3000)
2. Sign up / sign in with Clerk
3. Upload a **PDF** or **image** (wait until the worker finishes — check worker logs)
4. Ask questions in the chat panel
5. Expand **Sources** to open the cited PDF page or image
6. Optionally toggle **Shared** to copy a read-only chat link (`/?chat=<id>`)
7. Open [http://localhost:3000/explain?q=your+question](http://localhost:3000/explain?q=your+question) to see vector hits, BM25 hits, fusion, and the local rerank

---

## Important API routes

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/upload/pdf` | Bearer | Upload PDF → queue indexing |
| `POST` | `/upload/image` | Bearer | Upload image → OCR + index |
| `GET`  | `/search?q=` | Bearer | Hybrid RAG Q&A for current user |
| `GET`  | `/explain?q=` | Bearer | Vector, BM25, fusion, and rerank stages |
| `GET`  | `/files?path=` | Bearer | Download/open owned file |
| `GET`  | `/chats` | Bearer | List your chats |
| `POST` | `/chats` | Bearer | Create chat |
| `GET`  | `/chats/:id` | Bearer | Get chat (owner, or anyone if `isReadable`) |
| `PATCH`| `/chats/:id` | Bearer | Update title / `isReadable` (owner) |
| `POST` | `/chats/:id/messages` | Bearer | Append messages (owner) |
| `DELETE` | `/chats/:id` | Bearer | Delete chat (owner) |

All protected routes expect:

```http
Authorization: Bearer <Clerk session JWT>
```

---

## Tech stack

| Layer | Tech |
|-------|------|
| Frontend | Next.js, React, Tailwind, Clerk |
| Backend | Express, Multer, BullMQ |
| Auth | Clerk (Next.js + `@clerk/express`) |
| Embeddings / LLM | Google Gemini via LangChain / Generative AI SDK |
| Vector DB | Qdrant (dense vectors + BM25 text index) |
| Reranker | Local `BAAI/bge-reranker-v2-m3` (Transformers, port 8001) |
| Queue | Valkey/Redis + BullMQ |
| OCR | Tesseract.js |
| Chat DB | MongoDB (Mongoose) |

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Upload works but search finds nothing | Ensure **worker** is running; re-upload after sign-in so chunks get `userId` |
| `Unauthorized` on API | Sign in; client must send Clerk Bearer token |
| Docker / `docker` not found | Start Docker Desktop; ensure `~/.docker/bin` is on `PATH` |
| Mongo connection errors | Allow your IP in Atlas Network Access; check `MONGODB_URI` |
| Qdrant errors | `docker compose ps` and open http://localhost:6333/dashboard |
| Search fails with “Local reranker is not running” | Start `bge-reranker/run.sh` and wait until port 8001 answers `/health` |
| `venv` / `pip` crash on `pyexpat` | Use the `DYLD_LIBRARY_PATH` command in the reranker setup above |
| OCR weak results | Use sharp, high-contrast images with clear printed text |

---

## Security notes

- Do not commit secrets (`.env`, API keys, Mongo passwords)
- Search is scoped by Clerk `userId` — re-upload documents after enabling auth so vectors are tagged
- Shared chats (`isReadable: true`) are **read-only** for other signed-in users

---

## License

ISC
