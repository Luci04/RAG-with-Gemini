import torch
from fastapi import FastAPI
from pydantic import BaseModel, Field
from transformers import AutoModelForSequenceClassification, AutoTokenizer

MODEL = "BAAI/bge-reranker-v2-m3"
DEVICE = "mps" if torch.backends.mps.is_available() else "cpu"

tokenizer = AutoTokenizer.from_pretrained(MODEL)
model = AutoModelForSequenceClassification.from_pretrained(MODEL)
model.eval().to(DEVICE)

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

    pairs = [[body.query, text] for text in body.texts]
    with torch.no_grad():
        inputs = tokenizer(
            pairs,
            padding=True,
            truncation=True,
            max_length=512,
            return_tensors="pt",
        ).to(DEVICE)
        logits = model(**inputs).logits.view(-1).float()
        scores = torch.sigmoid(logits).detach().cpu().tolist()

    return {"scores": scores}
