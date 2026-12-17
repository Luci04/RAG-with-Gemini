import threading
import time

import torch
from fastapi import FastAPI
from pydantic import BaseModel, Field
from transformers import AutoModelForSequenceClassification, AutoTokenizer

# BAAI/bge-reranker-v2-m3 is 2.3 GB. On this 8 GB Mac the weights were paged
# out, and the next score spent about 25 seconds reading them back. This
# cross-encoder is about 80 MB, so it stays resident. CPU matmul in the local
# PyTorch build overflows, so Apple GPU is the path that returns real scores.
MODEL = "cross-encoder/ms-marco-MiniLM-L-6-v2"
DEVICE = "mps" if torch.backends.mps.is_available() else "cpu"
MAX_LENGTH = 256

print(f"Loading {MODEL} on {DEVICE}.", flush=True)
tokenizer = AutoTokenizer.from_pretrained(MODEL)
model = AutoModelForSequenceClassification.from_pretrained(MODEL)
model.eval().to(DEVICE)

_jobs = []
_jobs_ready = threading.Condition()


def score_pairs(pairs):
    with torch.inference_mode():
        inputs = tokenizer(
            pairs,
            padding=True,
            truncation=True,
            max_length=MAX_LENGTH,
            return_tensors="pt",
        )
        inputs = {key: value.to(DEVICE) for key, value in inputs.items()}
        logits = model(**inputs).logits.view(-1).float()
        if DEVICE == "mps":
            torch.mps.synchronize()
        return torch.sigmoid(logits).detach().cpu().tolist()


def _model_loop():
    while True:
        with _jobs_ready:
            while not _jobs:
                _jobs_ready.wait()
            job = _jobs.pop(0)
        try:
            job["result"] = score_pairs(job["pairs"])
        except Exception as exc:
            job["error"] = exc
        finally:
            job["done"].set()


def score_on_model_thread(pairs):
    job = {"pairs": pairs, "done": threading.Event(), "result": None, "error": None}
    with _jobs_ready:
        _jobs.append(job)
        _jobs_ready.notify()
    job["done"].wait()
    if job["error"] is not None:
        raise job["error"]
    return job["result"]


threading.Thread(target=_model_loop, name="reranker", daemon=True).start()
started = time.perf_counter()
score_on_model_thread([["warmup", "warmup passage about a full stack developer"]])
print(f"Reranker ready: {MODEL} on {DEVICE} (warmup {time.perf_counter() - started:.2f}s)", flush=True)

app = FastAPI()


class RerankRequest(BaseModel):
    query: str
    texts: list[str] = Field(default_factory=list)


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL, "device": DEVICE}


@app.post("/rerank")
def rerank(body: RerankRequest):
    if not body.texts:
        return {"scores": []}

    started = time.perf_counter()
    scores = score_on_model_thread([[body.query, text] for text in body.texts])
    if any(score != score for score in scores):
        raise RuntimeError("Reranker returned an invalid score")
    print(
        f"Reranked {len(body.texts)} passages in {time.perf_counter() - started:.3f}s",
        flush=True,
    )
    return {"scores": scores}
