# RAG with Gemini

Chat with your **PDFs** and **images** using Retrieval-Augmented Generation (RAG).

Upload a document → text is extracted (PDF parse or image OCR) → chunked → embedded with **Gemini** → stored in **Qdrant**. A question is matched by meaning and by words, then a local reranker picks the chunks **Gemini** answers from. Similar questions reuse that answer from a **Redis** semantic cache. Auth is handled by **Clerk**, chats are saved in **MongoDB**, and heavy work runs in the background via **BullMQ + Valkey/Redis**.

---

## Features

- Clerk sign-in / sign-up (app is gated until authenticated)
- PDF upload + image upload (OCR via Tesseract.js)
- Async processing queue (BullMQ)
- Gemini embeddings (`gemini-embedding-001`) + Gemini answers
- Hybrid retrieval: vector search + BM25, merged with reciprocal rank fusion
- Local cross-encoder reranker (`cross-encoder/ms-marco-MiniLM-L-6-v2`, about 80 MB). Replacing the 2.3 GB `BAAI/bge-reranker-v2-m3` model cut rerank time by about **90%** on an 8 GB Mac (about 25 seconds down to under a second), because the large weights were being paged out of memory
- Redis semantic cache for repeated or similar questions
- Explain page at `/explain?q=` that shows each retrieval stage and how long it took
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
5. Reciprocal rank fusion merges the two lists and keeps the top 5
6. The local reranker scores those candidates against the question. Chunks scored above 0 are kept (up to 4)
7. Those chunks are sent to Gemini as context
8. The question and answer are stored in Redis. A later question with a very similar embedding returns the cached answer
9. Answer + sources are returned; client can save them to a chat in MongoDB

`GET /explain?q=` returns every stage (vector hits, BM25 hits, fusion, reranker scores, the chunks sent to Gemini, and the time each stage took) for the signed-in user. The page is separate from chat.

### Upload flow

1. Client uploads PDF → `POST /upload/pdf` or image → `POST /upload/image`
2. File is stored under `server/uploads/{pdf|images}/<userId>/`
3. A BullMQ job is queued
4. Worker extracts text → splits into chunks → embeds → writes to Qdrant with `metadata.userId`

---

## Project structure

```text
.
├── docker-compose.yml      # Valkey, Qdrant, and the app image
├── Dockerfile              # Node.js API, worker, web app, and Python reranker
├── docker/entrypoint.sh
├── .env.example
├── bge-reranker/           # Cross-encoder (also runnable on the host)
│   ├── Dockerfile
│   ├── app.py
│   ├── requirements.txt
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
    ├── semantic-cache.js   # Redis cache of similar questions and answers
    ├── load-env.js         # Loads the repo-root .env
    ├── worker.js           # PDF / image indexing worker
    ├── db.js               # MongoDB connection
    ├── models/Chat.js
    ├── routes/chats.js
    └── uploads/            # Local files (gitignored)
```

---

## Prerequisites

- **Docker Desktop**
- Accounts / keys:
  - [Clerk](https://clerk.com) (publishable + secret keys)
  - [Google AI Studio](https://aistudio.google.com/apikey) (`GOOGLE_API_KEY` for Gemini)
  - [MongoDB Atlas](https://www.mongodb.com/atlas) (or local MongoDB)

Node.js and Python are only needed if you run the apps on the host instead of in Docker.

---

## Setup

### 1. Configure environment

From the repo root:

```bash
cp .env.example .env
```

Fill in Clerk, `GOOGLE_API_KEY`, and `MONGODB_URI`. Do not commit `.env`.

`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `NEXT_PUBLIC_API_URL` are compiled into the web app when the image builds. After you change them, build again.

### 2. Start everything

```bash
docker compose up --build -d
```

One app image runs the Next.js UI, the Express API, the BullMQ worker, and the Python reranker (`torch`, `transformers`, `fastapi`, `uvicorn`). Valkey and Qdrant stay as their own containers because they are databases.

| Port | Process |
|------|---------|
| 3000 | Web app |
| 8000 | API |
| 8001 | Reranker |
| 6379 | Valkey |
| 6333 | Qdrant |

The first start downloads `cross-encoder/ms-marco-MiniLM-L-6-v2` into a Docker volume. Wait until http://127.0.0.1:8001/health answers, then open http://localhost:3000.

On a fresh Qdrant volume the API creates the `pdf-docs` collection. That call uses `GOOGLE_API_KEY`.

### 3. Run on the host instead

Stop the app container first so ports 3000, 8000, and 8001 are free (`docker compose stop app`). You can leave Valkey and Qdrant running.

```bash
cd client && npm install && cd ..
cd server && npm install && cd ..
```

The API and the Next.js app both read the repo-root `.env`. `npm run dev` in `client/` links `client/.env` to that file. For host processes, `QDRANT_URL` is `http://localhost:6333`. Leave `REDIS_HOST` unset.

Homebrew Python on macOS can fail to create a virtualenv because it loads the system `libexpat`. `run.sh` points Python at Homebrew’s library before it starts.

```bash
cd bge-reranker
export DYLD_LIBRARY_PATH="/opt/homebrew/opt/expat/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
/opt/homebrew/bin/python3.12 -m venv venv --without-pip
./venv/bin/python -m ensurepip --upgrade
./venv/bin/python -m pip install -r requirements.txt
./run.sh
```

Then, in three terminals: `cd server && npm run dev`, `cd server && npm run worker`, and `cd client && npm run dev`.

### 4. Use the app

1. Open [http://localhost:3000](http://localhost:3000)
2. Sign up / sign in with Clerk
3. Upload a **PDF** or **image** (wait until the worker finishes — check worker logs)
4. Ask questions in the chat panel
5. Expand **Sources** to open the cited PDF page or image
6. Optionally toggle **Shared** to copy a read-only chat link (`/?chat=<id>`)
7. Open [http://localhost:3000/explain?q=your+question](http://localhost:3000/explain?q=your+question) to see vector hits, BM25 hits, fusion, the local rerank, and how long each stage took

---

## Important API routes

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/upload/pdf` | Bearer | Upload PDF → queue indexing |
| `POST` | `/upload/image` | Bearer | Upload image → OCR + index |
| `GET`  | `/search?q=` | Bearer | Hybrid RAG Q&A for current user |
| `GET`  | `/explain?q=` | Bearer | Vector, BM25, fusion, rerank, and the Gemini answer |
| `GET`, `POST` | `/extension/search` | None | Same stages across every indexed document, then the Gemini answer |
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
| Reranker | Local `cross-encoder/ms-marco-MiniLM-L-6-v2` (Transformers, port 8001). About 90% faster than `BAAI/bge-reranker-v2-m3` on an 8 GB Mac |
| Cache | Redis semantic cache of question embeddings and answers |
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
| Search fails because the reranker is not running | Wait until http://127.0.0.1:8001/health answers. The first start is still downloading `cross-encoder/ms-marco-MiniLM-L-6-v2` |
| Reranker takes tens of seconds | Use `cross-encoder/ms-marco-MiniLM-L-6-v2`. The previous 2.3 GB model was paged off an 8 GB Mac and the next score waited about 25 seconds to load it back |
| App container restarts immediately | Fill in `.env` (`MONGODB_URI`, Clerk, `GOOGLE_API_KEY`) and run `docker compose up --build -d` |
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
