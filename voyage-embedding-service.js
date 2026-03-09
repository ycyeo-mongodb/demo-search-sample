/**
 * MongoDB Atlas — Voyage AI Embedding Service
 *
 * Voyage AI is hosted directly on MongoDB Atlas.
 * Endpoint: https://ai.mongodb.com/v1/embeddings
 * Model: voyage-4-large (1024 dimensions, multilingual)
 *
 * Setup:
 *   1. Atlas Console → AI Models → Create model API key
 *   2. Set env: VOYAGE_API_KEY=<your-atlas-key>
 *
 * Features:
 *   - In-memory LRU cache (200 entries, 30min TTL) for query embeddings
 *   - Batch embedding with rate limiting for document ingestion
 *   - Multilingual: same model handles English, Japanese, Chinese, Indonesian, etc.
 *
 * IMPORTANT: The same model used to embed documents at ingest time MUST be used
 * to embed queries at search time. The vector search index numDimensions must
 * match the model output (1024 for voyage-4-large).
 */

const VOYAGE_API_URL = 'https://ai.mongodb.com/v1/embeddings';
const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY;
const VOYAGE_MODEL = 'voyage-4-large'; // 1024 dimensions

// ── In-Memory Embedding Cache ──
const QUERY_CACHE_MAX_SIZE = 200;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const queryEmbeddingCache = new Map();

function getCachedQueryEmbedding(query) {
  const key = query.toLowerCase().trim();
  const entry = queryEmbeddingCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    queryEmbeddingCache.delete(key);
    return null;
  }
  return entry.embedding;
}

function setCachedQueryEmbedding(query, embedding) {
  const key = query.toLowerCase().trim();
  if (queryEmbeddingCache.size >= QUERY_CACHE_MAX_SIZE) {
    const oldestKey = queryEmbeddingCache.keys().next().value;
    if (oldestKey) queryEmbeddingCache.delete(oldestKey);
  }
  queryEmbeddingCache.set(key, { embedding, timestamp: Date.now() });
}

/**
 * Generate embeddings for multiple texts.
 * Use inputType: 'document' for ingestion, 'query' for search.
 */
async function generateEmbeddings(texts, inputType = 'document') {
  if (!VOYAGE_API_KEY) {
    console.warn('VOYAGE_API_KEY not set, skipping embedding generation');
    return texts.map(() => []);
  }

  const t0 = Date.now();
  try {
    const response = await fetch(VOYAGE_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${VOYAGE_API_KEY}`,
      },
      body: JSON.stringify({
        input: texts,
        model: VOYAGE_MODEL,
        input_type: inputType,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error('Voyage AI API error:', error);
      return texts.map(() => []);
    }

    const data = await response.json();
    console.log(`[VOYAGE] generateEmbeddings(${texts.length} texts, ${inputType}) → ${Date.now() - t0}ms`);
    return data.data.map((item) => item.embedding);
  } catch (error) {
    console.error('Error generating embeddings:', error);
    return texts.map(() => []);
  }
}

/**
 * Generate embedding for a single search query.
 * Uses in-memory cache — repeated queries are instant (0ms).
 */
async function generateQueryEmbedding(query) {
  if (!VOYAGE_API_KEY) {
    console.warn('VOYAGE_API_KEY not set');
    return [];
  }

  const cached = getCachedQueryEmbedding(query);
  if (cached) {
    console.log(`[VOYAGE] Cache HIT for "${query}" (0ms)`);
    return cached;
  }

  const t0 = Date.now();
  try {
    const response = await fetch(VOYAGE_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${VOYAGE_API_KEY}`,
      },
      body: JSON.stringify({
        input: [query],
        model: VOYAGE_MODEL,
        input_type: 'query',
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error('Voyage AI API error:', error);
      return [];
    }

    const data = await response.json();
    const embedding = data.data[0].embedding;
    console.log(`[VOYAGE] Cache MISS for "${query}" → ${Date.now() - t0}ms`);

    setCachedQueryEmbedding(query, embedding);
    return embedding;
  } catch (error) {
    console.error('Error generating query embedding:', error);
    return [];
  }
}

/**
 * Batch process embeddings with rate limiting for document ingestion.
 */
async function batchGenerateEmbeddings(texts, batchSize = 100, delayMs = 100) {
  const results = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const embeddings = await generateEmbeddings(batch);
    results.push(...embeddings);
    if ((i + batchSize) % 1000 === 0) {
      console.log(`   Embedded ${Math.min(i + batchSize, texts.length)}/${texts.length}`);
    }
    if (i + batchSize < texts.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return results;
}

// ── Vector-Based Price Intent Detection ──
// Pre-compute anchor embeddings for "cheapest" and "expensive" intents.
// At search time, compare the query embedding against these anchors via cosine
// similarity. This catches novel phrasings like "best bang for my buck" that
// no keyword list would cover.

const INTENT_ANCHORS = [
  { label: 'cheapest',  type: 'cheapest',  phrases: ['I want the cheapest option, lowest price, budget-friendly, affordable, best deal, bargain'] },
  { label: 'expensive', type: 'expensive', phrases: ['I want the most expensive premium luxury option, high-end, top rated, best quality'] },
];

let intentAnchorsReady = false;
let intentAnchorsLoading = false;

function cosineSimilarity(a, b) {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot   += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function ensureIntentAnchors() {
  if (intentAnchorsReady || intentAnchorsLoading || !VOYAGE_API_KEY) return;
  intentAnchorsLoading = true;
  try {
    const texts = INTENT_ANCHORS.map(a => a.phrases[0]);
    const embeddings = await generateEmbeddings(texts, 'query');
    for (let i = 0; i < INTENT_ANCHORS.length; i++) {
      INTENT_ANCHORS[i].embedding = embeddings[i];
    }
    intentAnchorsReady = true;
    console.log('[INTENT] Anchor embeddings ready (cached permanently)');
  } catch (e) {
    console.error('[INTENT] Failed to generate anchor embeddings:', e);
  }
  intentAnchorsLoading = false;
}

/**
 * Detect price intent by comparing the query embedding against pre-computed
 * intent anchors. Returns null if no strong intent detected.
 *
 * @param {number[]} queryEmbedding — 1024-dim vector from Voyage AI
 * @param {number}   threshold      — minimum cosine similarity (default 0.62)
 */
async function detectVectorPriceIntent(queryEmbedding, threshold = 0.62) {
  await ensureIntentAnchors();
  if (!intentAnchorsReady || queryEmbedding.length === 0) return null;

  let best = null;
  for (const anchor of INTENT_ANCHORS) {
    if (!anchor.embedding || anchor.embedding.length === 0) continue;
    const sim = cosineSimilarity(queryEmbedding, anchor.embedding);
    if (sim >= threshold && (!best || sim > best.confidence)) {
      best = { type: anchor.type, confidence: sim };
    }
  }

  if (best) {
    console.log(`[INTENT] Vector detected: ${best.type} (confidence: ${best.confidence.toFixed(3)})`);
    return { ...best, method: 'vector' };
  }
  return null;
}

module.exports = {
  generateEmbeddings,
  generateQueryEmbedding,
  batchGenerateEmbeddings,
  detectVectorPriceIntent,
  cosineSimilarity,
  VOYAGE_MODEL,
};
