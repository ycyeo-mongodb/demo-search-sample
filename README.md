# MongoDB Atlas — Multilingual FAQ Search with Vector Search & Translate-on-Demand Caching

A reference implementation demonstrating:

1. **MongoDB Atlas Vector Search** with Voyage AI multilingual embeddings (`voyage-4-large`, 1024 dimensions)
2. **Translate-on-demand caching** — translates articles only when a user searches in a foreign language, then caches the translation permanently in MongoDB
3. **Multi-language detection** — supports CJK scripts (Japanese, Chinese, Korean, Thai), Cyrillic, Arabic, Devanagari, and Latin-script languages (Indonesian, French, Spanish, etc.)
4. **Application-level highlighting** — fuzzy/stem matching for English, bigram/substring matching for CJK, case-insensitive token matching for other scripts

## Architecture Overview

```
User Query ("パスワードを忘れた")
        │
        ▼
┌─────────────────────────┐
│  Language Detection      │  Unicode ranges (non-Latin) or stopword matching (Latin)
│  → Japanese detected     │
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  Voyage AI Embedding     │  voyage-4-large → 1024-dim vector
│  (ai.mongodb.com)        │  Multilingual: JA query embeds directly, no translation needed
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  MongoDB $vectorSearch   │  Cosine similarity against English article embeddings
│  faq_vector_index        │  Same vector space → cross-language matching works
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  Translation Cache Check │  db.faqarticles.find({ sourceArticleId: X, language: "ja" })
│                          │
│  HIT  → Use cached ver.  │  Cost: $0, ~1ms
│  MISS → Amazon Translate  │  Cost: ~$0.0001, ~800ms (first time only)
│         + store in MongoDB│  Next query → instant cache hit
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  Highlighted Response    │  "忘れた<mark>パスワード</mark>をリセットする方法"
│  in user's language      │
└─────────────────────────┘
```

## Key Design Decisions

### Embedding Model ↔ Vector Index Rule
The **same model** must be used for both document ingestion and query embedding. `voyage-4-large` outputs 1024 dimensions, so the vector index must be configured with `numDimensions: 1024` and `similarity: "cosine"`. Mixing models produces meaningless results.

### MongoDB as the Cache
Translated articles are stored as regular documents in the **same collection** (`faqarticles`), linked via `sourceArticleId`. No Redis, no TTLs, no separate infrastructure. A compound index `{ sourceArticleId: 1, language: 1 }` makes lookups sub-millisecond.

### Vector Search is Language-Agnostic
Voyage AI's multilingual model maps all languages to the same vector space. A Japanese query about "passwords" lands near an English article about "password reset" — no translation needed at the search layer. Translation is only used *after* search to present results in the user's language.

## Files

| File | Description |
|------|-------------|
| `faq-vector-search.js` | Complete FAQ search implementation — language detection, vector search, translate-on-demand caching, multi-language highlighting |
| `voyage-embedding-service.js` | Voyage AI embedding service with in-memory LRU cache |
| `faq-article-schema.js` | Mongoose schema for FAQ articles with translation cache support |

## Environment Variables Required

```bash
MONGODB_URI=mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/<db>
VOYAGE_API_KEY=<your-atlas-voyage-key>        # From Atlas → AI Models
AWS_ACCESS_KEY_ID=<your-aws-key>              # For Amazon Translate
AWS_SECRET_ACCESS_KEY=<your-aws-secret>
AWS_SESSION_TOKEN=<optional-session-token>
AWS_REGION=us-east-1
```

## Vector Search Index Definition

Create this index on the `faqarticles` collection in MongoDB Atlas:

```json
{
  "name": "faq_vector_index",
  "type": "vectorSearch",
  "definition": {
    "fields": [
      {
        "type": "vector",
        "path": "embedding",
        "numDimensions": 1024,
        "similarity": "cosine"
      },
      { "type": "filter", "path": "language" },
      { "type": "filter", "path": "category" }
    ]
  }
}
```

## Sample Query

```bash
curl -X POST http://localhost:3000/api/faq-search \
  -H "Content-Type: application/json" \
  -d '{"searchQuery": "パスワードを忘れた"}'
```

Response includes: translated & highlighted results, detected language, translation cache stats, and the actual MongoDB aggregation pipeline for debugging.
