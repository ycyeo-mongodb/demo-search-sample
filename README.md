# MongoDB Atlas — Search, Personalization & Recommendations Demo

A reference implementation demonstrating MongoDB Atlas capabilities for a gaming marketplace:

## Features

### 1. Multilingual FAQ Search (faq-vector-search.js)
- **MongoDB Atlas Vector Search** with Voyage AI multilingual embeddings (`voyage-4-large`, 1024 dimensions)
- **Translate-on-demand caching** — translates articles only when a user searches in a foreign language, then caches the translation permanently in MongoDB
- **Multi-language detection** — CJK scripts (Japanese, Chinese, Korean, Thai), Cyrillic, Arabic, Devanagari, and Latin-script languages (Indonesian, French, Spanish, etc.)
- **Application-level highlighting** — fuzzy/stem matching for English, bigram/substring matching for CJK, case-insensitive token matching for other scripts

### 2. Product Search with Hybrid Search & Personalization (product-search.js)
- **Atlas Search ($search)** — fuzzy text matching with typo tolerance (`maxEdits: 1`), wildcard prefix (`"valo*"` → `"valorant"`), multi-field boosting
- **Vector Search ($vectorSearch)** — semantic similarity via Voyage AI embeddings, runs in parallel with text search
- **Personalization at the database layer** — user's favorite games and purchase history injected as `compound.should` boosts directly into Atlas Search (no app-layer re-sorting)
- **Price intent detection** — keyword-based AND vector-based (cosine similarity to pre-computed "cheapest"/"expensive" anchor embeddings)
- **No abbreviation dictionary** — "wow" finds "World of Warcraft", "val" finds "Valorant" via vector embeddings; no synonym mapping needed

### 3. Recommendation Engine (recommendation-engine.js)
- **Profile-based recommendations** — analyze purchase history, allocate recommendation slots proportionally by game, generate per-game Voyage AI embeddings, run parallel `$vectorSearch` per game
- **Item-based "More Like This"** — uses a product's own embedding as the query vector for `$vectorSearch`
- **Fallback** — top seller per game category for anonymous users (SQL window function equivalent in one aggregation pass)

### 4. Voyage AI Embedding Service (voyage-embedding-service.js)
- Hosted on MongoDB Atlas (`ai.mongodb.com`) — no external vendor
- In-memory LRU cache (200 entries, 30min TTL) for query embeddings
- Batch embedding with rate limiting for document ingestion
- **Vector-based intent detection** — pre-computed anchor embeddings for "cheapest" and "expensive" intents, compared via cosine similarity

---

## Architecture — Product Search

```
User Query: "wow gold"  +  user=gamer123  +  mode=hybrid
        │
        ├─── Price Intent Detection ───────────────────────┐
        │    keyword: "cheap" → sort by price ASC           │
        │    vector:  cosine sim to "cheapest" anchor       │
        │                                                   │
        ├─── User Profile (MongoDB) ───────────────────────┤
        │    favoriteGames: [WoW, Valorant]                 │
        │    purchases: WoW: 3, Valorant: 1                 │
        │    → boost WoW +3.0, Valorant +1.5                │
        │                                                   │
        ▼                                                   ▼
┌───────────────────────────┐    ┌──────────────────────────────┐
│  ATLAS SEARCH ($search)    │    │  VOYAGE AI EMBEDDING          │
│                            │    │                               │
│  compound: {               │    │  "wow gold" → [0.04, -0.02…] │
│    must: [fuzzy + wildcard]│    │  (1024 dims, ~300ms)          │
│    should: [personalization│    │                               │
│             boosts]        │    │  No abbreviation dictionary!  │
│  }                         │    │  "wow" ≈ "World of Warcraft"  │
│                            │    │  via vector similarity        │
│  → 24 keyword matches      │    └──────────────┬───────────────┘
└────────────┬───────────────┘                    │
             │           ┌────────────────────────┘
             │           ▼
             │  ┌──────────────────────────────┐
             │  │  $vectorSearch                │
             │  │  queryVector: [0.04, -0.02…]  │
             │  │  numCandidates: 150, limit: 20│
             │  │  → semantic matches           │
             │  └──────────────┬───────────────┘
             │                 │
             ▼                 ▼
      ┌──────────────────────────────────┐
      │  MERGE                            │
      │  text results first (precise)     │
      │  + unique vector results (expand) │
      │  = final product list             │
      └──────────────────────────────────┘
```

## Architecture — Recommendation Engine

```
User "gamer123" → 200 recent orders
        │
        ▼
┌─────────────────────────────────────────┐
│  Step 1: Group by game                   │
│  WoW: 15 orders, Valorant: 8, Dota 2: 3 │
└──────────────────┬──────────────────────┘
                   ▼
┌─────────────────────────────────────────┐
│  Step 2: Proportional slot allocation    │
│  8 slots → WoW: 5, Valorant: 2, Dota: 1 │
└──────────────────┬──────────────────────┘
                   ▼
┌─────────────────────────────────────────┐
│  Step 3: Per-game Voyage AI embeddings   │
│  ONE batch call → 3 vectors (1024-dim)   │
│  Each vector = semantic profile of what   │
│  the user buys in that game              │
└──────────────────┬──────────────────────┘
                   ▼
┌─────────────────────────────────────────┐
│  Step 4: Parallel $vectorSearch per game │
│  3 queries via Promise.all() (~200ms)    │
│  Each filtered to its game + slot limit  │
│  → Combined: personalized recommendations│
└─────────────────────────────────────────┘
```

## Architecture — FAQ Search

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
│  (ai.mongodb.com)        │  Multilingual: JA query embeds directly
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  MongoDB $vectorSearch   │  Cosine similarity against English article embeddings
│  faq_vector_index        │  Same vector space → cross-language matching works
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  Translation Cache Check │  db.faqarticles.find({ sourceArticleId, language: "ja" })
│  HIT  → cached version   │  MISS → Amazon Translate + store in MongoDB
└──────────┬──────────────┘
           ▼
┌─────────────────────────┐
│  Highlighted Response    │
│  in user's language      │
└─────────────────────────┘
```

## Files

| File | Description |
|------|-------------|
| `product-search.js` | Hybrid search — Atlas Search + Vector Search in parallel, personalization boosts, price intent detection, no abbreviation dictionary |
| `recommendation-engine.js` | Profile-based (purchase history → per-game vectors → parallel $vectorSearch) + item-based ("More Like This") + fallback (popular) |
| `voyage-embedding-service.js` | Voyage AI embedding service with LRU cache + vector-based intent detection (cosine similarity to anchor embeddings) |
| `faq-vector-search.js` | Multilingual FAQ search — language detection, vector search, translate-on-demand caching, multi-script highlighting |
| `faq-article-schema.js` | Mongoose schema for FAQ articles with translation cache support |

## Key Design Decisions

### Embedding Model ↔ Vector Index Rule
The **same model** must be used for both document ingestion and query embedding. `voyage-4-large` outputs 1024 dimensions, so the vector index must be configured with `numDimensions: 1024` and `similarity: "cosine"`.

### Personalization at the Database Layer
User preferences are injected as `compound.should` boosts into Atlas Search — not as application-layer re-sorting. This means MongoDB's search engine handles both relevance ranking and personalization in a single scoring pass. The result: one system, one round trip, 50-150ms latency.

### No Abbreviation Dictionary
Vector embeddings from Voyage AI inherently understand that "wow" = "World of Warcraft", "val" = "Valorant". New games launch? Just add products — no dictionary maintenance needed.

### Vector-Based Intent Detection
Instead of maintaining keyword lists for price intent, pre-computed "anchor" embeddings for "cheapest" and "expensive" are compared against the query embedding via cosine similarity. This catches novel phrasings like "best bang for my buck" → cheapest.

### MongoDB as the Translation Cache
Translated FAQ articles are stored in the same collection, linked via `sourceArticleId`. No Redis, no TTLs, no separate infrastructure.

## Environment Variables

```
MONGODB_URI=mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/<db>
VOYAGE_API_KEY=<your-atlas-voyage-key>        # From Atlas → AI Models
AWS_ACCESS_KEY_ID=<your-aws-key>              # For Amazon Translate (FAQ only)
AWS_SECRET_ACCESS_KEY=<your-aws-secret>
AWS_SESSION_TOKEN=<optional-session-token>
AWS_REGION=us-east-1
```

## Required Atlas Indexes

### Atlas Search Index (products collection)
```json
{
  "name": "default",
  "mappings": {
    "dynamic": false,
    "fields": {
      "title": [{ "type": "string" }, { "type": "autocomplete", "tokenization": "edgeGram", "minGrams": 2 }],
      "description": { "type": "string" },
      "gameName": [{ "type": "string" }, { "type": "stringFacet" }],
      "serviceType": [{ "type": "string" }, { "type": "stringFacet" }],
      "tags": { "type": "string" }
    }
  }
}
```

### Vector Search Index (products collection)
```json
{
  "name": "vector_index",
  "type": "vectorSearch",
  "definition": {
    "fields": [
      { "type": "vector", "path": "embedding", "numDimensions": 1024, "similarity": "cosine" },
      { "type": "filter", "path": "gameName" },
      { "type": "filter", "path": "serviceType" },
      { "type": "filter", "path": "price" }
    ]
  }
}
```

### Vector Search Index (faqarticles collection)
```json
{
  "name": "faq_vector_index",
  "type": "vectorSearch",
  "definition": {
    "fields": [
      { "type": "vector", "path": "embedding", "numDimensions": 1024, "similarity": "cosine" },
      { "type": "filter", "path": "language" },
      { "type": "filter", "path": "category" }
    ]
  }
}
```
