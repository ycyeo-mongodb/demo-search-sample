/**
 * Product Search — Hybrid Search with Personalization
 *
 * Demonstrates:
 *  1. Atlas Search ($search) — fuzzy text + wildcard prefix + personalization boosts
 *  2. Vector Search ($vectorSearch) — semantic similarity via Voyage AI embeddings
 *  3. Parallel execution of both, then merge (text first, vector as "semantic expansion")
 *  4. Price intent detection — keyword-based AND vector-based (no dictionary needed)
 *  5. No abbreviation dictionary — "wow" finds "World of Warcraft" via embeddings
 *
 * Dependencies: mongoose, voyage-embedding-service.js (in this repo)
 *
 * Environment Variables:
 *   MONGODB_URI          — MongoDB connection string
 *   VOYAGE_API_KEY       — Atlas-hosted Voyage AI key (from Atlas → AI Models)
 */

'use strict';

const mongoose = require('mongoose');

// ---------------------------------------------------------------------------
// Voyage AI helper — import from the companion file in this repo
// ---------------------------------------------------------------------------
const { generateQueryEmbedding, detectVectorPriceIntent } = require('./voyage-embedding-service');

// ---------------------------------------------------------------------------
// Mongoose models (inline for portability)
// ---------------------------------------------------------------------------

const ProductSchema = new mongoose.Schema({
  title:            { type: String, required: true, index: true },
  description:      { type: String, required: true },
  price:            { type: Number, required: true, min: 0, index: true },
  originalPrice:    { type: Number, min: 0 },
  currency:         { type: String, default: 'USD' },
  gameName:         { type: String, required: true, index: true },
  serviceType:      { type: String, required: true, enum: ['Currency','Accounts','Items','Boosting','Services','Skins'], index: true },
  sellerId:         { type: String, required: true, index: true },
  sellerName:       { type: String, required: true },
  sellerRating:     { type: Number, required: true, min: 0, max: 5 },
  sellerDeliveryTime: { type: String, required: true },
  stock:            { type: Number, required: true, min: 0 },
  sold:             { type: Number, default: 0 },
  imageUrl:         String,
  images:           { type: [String], default: [] },
  isVerified:       { type: Boolean, default: false },
  isFeatured:       { type: Boolean, default: false },
  attributes:       { type: mongoose.Schema.Types.Mixed, required: true },
  embedding:        { type: [Number], index: false },
  searchText:       String,
  tags:             { type: [String], index: true },
}, { timestamps: true });

ProductSchema.index({ gameName: 1, serviceType: 1 });
ProductSchema.index({ gameName: 1, price: 1 });
ProductSchema.index(
  { title: 'text', description: 'text', gameName: 'text', tags: 'text' },
  { weights: { title: 10, gameName: 5, tags: 3, description: 1 } }
);

const UserSchema = new mongoose.Schema({
  username:        { type: String, required: true, unique: true, index: true },
  email:           { type: String, required: true, unique: true },
  displayName:     { type: String, required: true },
  role:            { type: String, enum: ['buyer','seller','both'], default: 'both' },
  rating:          { type: Number, default: 5, min: 0, max: 5 },
  favoriteGames:   { type: [String], default: [] },
  totalPurchases:  { type: Number, default: 0 },
  totalSpent:      { type: Number, default: 0 },
  recentPurchases: { type: [mongoose.Schema.Types.Mixed], default: [] },
  isVerified:      { type: Boolean, default: false },
  isPremiumSeller: { type: Boolean, default: false },
}, { timestamps: true });

function getProduct() {
  return mongoose.models.Product || mongoose.model('Product', ProductSchema);
}
function getUser() {
  return mongoose.models.User || mongoose.model('User', UserSchema);
}

// ---------------------------------------------------------------------------
// Price intent detection (keyword-based)
// ---------------------------------------------------------------------------
const CHEAPEST_KEYWORDS = ['cheapest','cheap','budget','lowest price','best deal','affordable','inexpensive','bargain'];
const EXPENSIVE_KEYWORDS = ['expensive','premium','luxury','high-end','most expensive','best','top rated'];

function detectPriceIntent(query) {
  const lower = query.toLowerCase();
  let clean = query;
  let wantsCheapest = false;
  let wantsExpensive = false;

  for (const kw of CHEAPEST_KEYWORDS) {
    if (lower.includes(kw)) { wantsCheapest = true; clean = clean.replace(new RegExp(kw, 'gi'), '').trim(); }
  }
  for (const kw of EXPENSIVE_KEYWORDS) {
    if (lower.includes(kw)) { wantsExpensive = true; clean = clean.replace(new RegExp(kw, 'gi'), '').trim(); }
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  return { wantsCheapest, wantsExpensive, cleanQuery: clean };
}

// ---------------------------------------------------------------------------
// Personalization — fetch user profile, compute Atlas Search score boosts
// ---------------------------------------------------------------------------
async function buildPersonalizationBoosts(userId) {
  const boosts = [];
  let info = null;

  if (!userId) return { boosts, info };

  try {
    const User = getUser();
    const user = await User.findOne({ username: userId }).lean();
    if (!user) return { boosts, info };

    const purchasedGames = new Map();
    const favoriteGames = user.favoriteGames || [];

    if (user.recentPurchases && Array.isArray(user.recentPurchases)) {
      for (const purchase of user.recentPurchases) {
        const g = purchase.productGame;
        if (g) purchasedGames.set(g, (purchasedGames.get(g) || 0) + 1);
      }
    }

    const allGames = new Set([...favoriteGames, ...purchasedGames.keys()]);
    for (const gameName of allGames) {
      const count = purchasedGames.get(gameName) || 0;
      const isFav = favoriteGames.includes(gameName);
      // Formula: (purchaseCount × 0.5) + (isFavorite ? 1.5 : 0)
      const boost = (count * 0.5) + (isFav ? 1.5 : 0);
      if (boost > 0) {
        const reasons = [];
        if (count > 0) reasons.push(`${count} purchase${count > 1 ? 's' : ''} (×0.5)`);
        if (isFav)     reasons.push('favorite (+1.5)');
        boosts.push({ game: gameName, boost, reason: reasons.join(' + ') });
      }
    }
    boosts.sort((a, b) => b.boost - a.boost);

    info = {
      applied: boosts.length > 0,
      favoriteGames: Array.from(allGames),
      purchasedGames: Object.fromEntries(purchasedGames),
      boosts,
    };
  } catch (e) {
    console.error('Personalization fetch failed:', e);
  }
  return { boosts, info };
}

// ---------------------------------------------------------------------------
// Main search handler
// ---------------------------------------------------------------------------

/**
 * handleProductSearch — drop-in function for Express/Fastify/Lambda.
 *
 * @param {Object} params
 * @param {string}  params.query       — search query text
 * @param {string}  params.game        — game filter (optional)
 * @param {string}  params.serviceType — service type filter (optional)
 * @param {number}  params.minPrice    — min price filter (optional)
 * @param {number}  params.maxPrice    — max price filter (optional)
 * @param {number}  params.page        — page number (default 1)
 * @param {number}  params.pageSize    — results per page (default 24)
 * @param {string}  params.userId      — logged-in username for personalization (optional)
 * @param {string}  params.mode        — 'text' | 'hybrid' (default 'text')
 * @returns {Object}
 */
async function handleProductSearch({
  query = '',
  game = '',
  serviceType = '',
  minPrice,
  maxPrice,
  page = 1,
  pageSize = 24,
  userId = '',
  mode = 'text',
} = {}) {
  const startTime = Date.now();
  const timings = {};
  const Product = getProduct();

  // 1. Price intent
  const priceIntent = query
    ? detectPriceIntent(query)
    : { wantsCheapest: false, wantsExpensive: false, cleanQuery: query };
  const searchQuery = priceIntent.cleanQuery || query;

  // 2. Personalization
  const { boosts: personalizationBoosts, info: personalizationInfo } =
    await buildPersonalizationBoosts(userId);

  // 3. Build Atlas Search pipeline
  const pipeline = [];
  let searchMethod = 'atlas_search';

  if (searchQuery) {
    const isMultiWord = searchQuery.trim().split(/\s+/).length > 1;
    const terms = searchQuery.trim().split(/\s+/);

    // Text clauses — fuzzy + wildcard prefix
    const textClauses = [
      { text: { query: searchQuery, path: 'title',       fuzzy: { maxEdits: 1, prefixLength: 2, maxExpansions: 20 }, matchCriteria: isMultiWord ? 'all' : 'any', score: { boost: { value: 3 } } } },
      { text: { query: searchQuery, path: 'description', fuzzy: { maxEdits: 1, prefixLength: 2, maxExpansions: 20 }, matchCriteria: isMultiWord ? 'all' : 'any' } },
      { text: { query: searchQuery, path: 'gameName',    fuzzy: { maxEdits: 1, prefixLength: 2, maxExpansions: 20 }, score: { boost: { value: 2 } } } },
      { text: { query: searchQuery, path: 'serviceType', fuzzy: { maxEdits: 1, prefixLength: 2, maxExpansions: 20 }, score: { boost: { value: 2 } } } },
      { text: { query: searchQuery, path: 'tags',        fuzzy: { maxEdits: 1, prefixLength: 2, maxExpansions: 20 } } },
    ];

    // Wildcard prefix — "valo" → "valo*" matches "valorant"
    for (const term of terms) {
      if (term.length >= 3) {
        textClauses.push(
          { wildcard: { query: `${term.toLowerCase()}*`, path: 'title',    allowAnalyzedField: true, score: { boost: { value: 2.5 } } } },
          { wildcard: { query: `${term.toLowerCase()}*`, path: 'gameName', allowAnalyzedField: true, score: { boost: { value: 3 } } } },
          { wildcard: { query: `${term.toLowerCase()}*`, path: 'tags',     allowAnalyzedField: true } },
        );
      }
    }

    // Personalization — compound.should (ranking only, not filtering)
    const personalizationClauses = personalizationBoosts.map(b => ({
      text: { query: b.game, path: 'gameName', score: { boost: { value: b.boost } } },
    }));

    pipeline.push({
      $search: {
        index: 'default',
        compound: {
          must: [{
            compound: { should: textClauses, minimumShouldMatch: 1 },
          }],
          should: personalizationClauses,
        },
      },
    });
  }

  // Post-search filters
  const matchStage = {};
  if (game)        matchStage.gameName = game;
  if (serviceType) matchStage.serviceType = serviceType;
  if (minPrice || maxPrice) {
    matchStage.price = {};
    if (minPrice) matchStage.price.$gte = parseFloat(minPrice);
    if (maxPrice) matchStage.price.$lte = parseFloat(maxPrice);
  }

  if (searchQuery) {
    pipeline.push({ $addFields: { searchScore: { $meta: 'searchScore' } } });
  }

  // Strip embedding field (~8KB per doc) before $facet for performance
  pipeline.push({ $project: { embedding: 0 } });
  if (searchQuery) pipeline.push({ $limit: 2000 });

  // $facet — products, game counts, service type counts, total count in ONE query
  pipeline.push({
    $facet: {
      gamesFacet: [
        { $group: { _id: '$gameName', count: { $sum: 1 } } },
        { $project: { value: '$_id', count: 1, _id: 0 } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ],
      serviceTypesFacet: [
        { $group: { _id: '$serviceType', count: { $sum: 1 } } },
        { $project: { value: '$_id', count: 1, _id: 0 } },
        { $sort: { count: -1 } },
      ],
      products: [
        ...(Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : []),
        { $sort: priceIntent.wantsCheapest
            ? { price: 1 }
            : priceIntent.wantsExpensive
              ? { price: -1 }
              : searchQuery ? { searchScore: -1 } : { sold: -1, price: 1 }
        },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        { $project: { searchScore: 0 } },
      ],
      totalCount: [
        ...(Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : []),
        { $count: 'count' },
      ],
    },
  });

  // -----------------------------------------------------------------------
  // Parallel: Atlas Search + Voyage AI embedding (hybrid mode only)
  // -----------------------------------------------------------------------
  const useVectorSearch = mode === 'hybrid';

  const embeddingPromise = (useVectorSearch && searchQuery)
    ? Promise.race([
        generateQueryEmbedding(searchQuery),
        new Promise(resolve => setTimeout(() => resolve([]), 3000)),
      ]).catch(() => [])
    : Promise.resolve([]);

  const atlasPromise = Product.aggregate(pipeline)
    .then(res => ({ ok: true, data: res[0] }))
    .catch(err => ({ ok: false, error: err }));

  const tParallel = Date.now();
  const [atlasResult, embedding] = await Promise.all([atlasPromise, embeddingPromise]);
  timings.parallelPhase = Date.now() - tParallel;

  let result;
  let usedFallback = false;

  if (atlasResult.ok) {
    result = atlasResult.data;
  } else {
    // Regex fallback when Atlas Search index isn't available
    console.warn('Atlas Search failed, using regex fallback:', atlasResult.error?.message);
    usedFallback = true;
    searchMethod = 'regex_fallback';

    const fallback = [];
    if (searchQuery) {
      fallback.push({
        $match: {
          $or: [
            { title:       { $regex: searchQuery, $options: 'i' } },
            { description: { $regex: searchQuery, $options: 'i' } },
            { gameName:    { $regex: searchQuery, $options: 'i' } },
            { tags:        { $regex: searchQuery, $options: 'i' } },
          ],
        },
      });
    }
    if (Object.keys(matchStage).length > 0) fallback.push({ $match: matchStage });
    fallback.push({
      $facet: {
        products:         [{ $sort: { sold: -1, price: 1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }, { $project: { embedding: 0 } }],
        totalCount:       [{ $count: 'count' }],
        gamesFacet:       [{ $group: { _id: '$gameName', count: { $sum: 1 } } }, { $project: { value: '$_id', count: 1, _id: 0 } }, { $sort: { count: -1 } }, { $limit: 10 }],
        serviceTypesFacet:[{ $limit: 500 }, { $group: { _id: '$serviceType', count: { $sum: 1 } } }, { $project: { value: '$_id', count: 1, _id: 0 } }, { $sort: { count: -1 } }],
      },
    });
    [result] = await Product.aggregate(fallback);
  }

  // -----------------------------------------------------------------------
  // Vector Search (runs only in hybrid mode, after embedding resolves)
  // -----------------------------------------------------------------------
  let vectorProducts = [];
  let vectorSearchStatus = 'skipped';

  if (useVectorSearch && searchQuery && !usedFallback && embedding && embedding.length > 0) {
    try {
      vectorProducts = await Product.aggregate([
        { $vectorSearch: { index: 'vector_index', path: 'embedding', queryVector: embedding, numCandidates: 150, limit: 20 } },
        { $addFields: { vectorScore: { $meta: 'vectorSearchScore' } } },
        { $project: { embedding: 0 } },
      ]);
      vectorSearchStatus = vectorProducts.length > 0 ? 'success' : 'empty';
    } catch (err) {
      vectorSearchStatus = 'error';
      console.error('$vectorSearch error:', err.message);
    }
  } else if (useVectorSearch && searchQuery && !usedFallback) {
    vectorSearchStatus = 'timeout';
  }

  // -----------------------------------------------------------------------
  // Vector-based price intent (catches phrases keyword list can't)
  // "best bang for my buck" → cosine similarity to "cheapest" anchor → sort by price
  // -----------------------------------------------------------------------
  let intentMethod = 'none';
  if (priceIntent.wantsCheapest || priceIntent.wantsExpensive) intentMethod = 'keyword';

  if (embedding && embedding.length > 0 && !priceIntent.wantsCheapest && !priceIntent.wantsExpensive) {
    const vectorIntent = await detectVectorPriceIntent(embedding);
    if (vectorIntent) {
      intentMethod = 'vector';
      if (vectorIntent.type === 'cheapest') priceIntent.wantsCheapest = true;
      else                                   priceIntent.wantsExpensive = true;

      if (result.products) {
        result.products.sort((a, b) =>
          vectorIntent.type === 'cheapest' ? a.price - b.price : b.price - a.price
        );
      }
    }
  }

  // -----------------------------------------------------------------------
  // Merge: text results first, then unique vector results
  // -----------------------------------------------------------------------
  const textProducts = result.products || [];
  const textIds = new Set(textProducts.map(p => p._id.toString()));
  const uniqueVector = vectorProducts
    .filter(p => !textIds.has(p._id.toString()))
    .map(p => ({ ...p, _fromVector: true }));

  return {
    products: [...textProducts, ...uniqueVector],
    facets: {
      games:        result.gamesFacet        || [],
      serviceTypes: result.serviceTypesFacet || [],
    },
    totalCount: (result.totalCount?.[0]?.count || 0) + uniqueVector.length,
    page,
    pageSize,
    metadata: {
      searchMode:         mode,
      searchMethod:       vectorSearchStatus === 'success' ? 'hybrid' : searchMethod,
      textResults:        textProducts.length,
      vectorResults:      uniqueVector.length,
      vectorSearchStatus,
      intentDetection:    intentMethod,
      usedFallback,
      personalization:    personalizationInfo,
      executionTimeMs:    Date.now() - startTime,
    },
  };
}

module.exports = { handleProductSearch, detectPriceIntent, buildPersonalizationBoosts };
