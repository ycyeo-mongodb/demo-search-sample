/**
 * Recommendation Engine — Profile-Based + Item-Based
 *
 * Demonstrates:
 *  1. Profile-based recs — analyze purchase history, allocate slots proportionally,
 *     generate per-game Voyage AI embeddings, run parallel $vectorSearch per game
 *  2. Item-based recs    — "More Like This" using the product's own embedding
 *  3. Fallback            — top seller per game for anonymous users
 *
 * Key MongoDB benefits:
 *  - $facet for multiple recommendation strategies in one query
 *  - $vectorSearch for semantic similarity
 *  - Aggregation pipeline replaces what would need Redis + Elasticsearch + PostgreSQL
 *
 * Dependencies: mongoose, voyage-embedding-service.js (in this repo)
 *
 * Environment Variables:
 *   MONGODB_URI     — MongoDB connection string
 *   VOYAGE_API_KEY  — Atlas-hosted Voyage AI key
 */

'use strict';

const mongoose = require('mongoose');
const { generateEmbeddings } = require('./voyage-embedding-service');

// ---------------------------------------------------------------------------
// Mongoose models (inline for portability — same schemas as product-search.js)
// ---------------------------------------------------------------------------

const OrderSchema = new mongoose.Schema({
  buyerId:       { type: String, required: true, index: true },
  buyerUsername:  { type: String, required: true },
  sellerId:      { type: String, required: true },
  sellerUsername: { type: String, required: true },
  product: {
    productId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    title:       { type: String, required: true },
    gameName:    { type: String, required: true },
    serviceType: String,
    price:       { type: Number, required: true },
    quantity:    { type: Number, default: 1 },
    attributes:  mongoose.Schema.Types.Mixed,
    imageUrl:    String,
  },
  totalAmount:    { type: Number, required: true },
  currency:       { type: String, default: 'USD' },
  status:         { type: String, enum: ['pending','processing','completed','cancelled','refunded'], default: 'completed' },
  deliveryMethod: String,
  deliveryStatus: { type: String, enum: ['pending','in_progress','delivered'], default: 'delivered' },
  deliveredAt:    Date,
  paymentMethod:  { type: String, default: 'Credit Card' },
  paymentStatus:  { type: String, enum: ['pending','paid','failed'], default: 'paid' },
}, { timestamps: true });

OrderSchema.index({ buyerUsername: 1, createdAt: -1 });

const ProductSchema = new mongoose.Schema({
  title:       { type: String, required: true },
  price:       { type: Number, required: true },
  gameName:    { type: String, required: true },
  serviceType: { type: String, required: true },
  imageUrl:    String,
  sellerName:  String,
  embedding:   { type: [Number], index: false },
  sold:        { type: Number, default: 0 },
  rating:      { type: Number, default: 5 },
}, { timestamps: true, strict: false });

function getOrder()   { return mongoose.models.Order   || mongoose.model('Order',   OrderSchema); }
function getProduct() { return mongoose.models.Product || mongoose.model('Product', ProductSchema); }

// ---------------------------------------------------------------------------
// 1. Profile-Based Recommendations
//    Steps: Analyze orders → Allocate slots → Per-game embeddings → Parallel $vectorSearch
// ---------------------------------------------------------------------------

/**
 * @param {string} username — the buyer's username
 * @param {number} limit    — total recommendation slots (default 8)
 * @returns {{ products: object[], explanation: object, executionTimeMs: number }}
 */
async function getProfileRecommendations(username, limit = 8) {
  const startTime = Date.now();
  const Order   = getOrder();
  const Product = getProduct();

  if (!username) throw new Error('username is required');

  // Step 1: Fetch recent orders and group by game
  const orders = await Order.find({ buyerUsername: username })
    .sort({ createdAt: -1 })
    .limit(200)
    .select('product.title product.gameName product.serviceType')
    .lean();

  if (orders.length === 0) {
    return { products: [], explanation: null, executionTimeMs: Date.now() - startTime };
  }

  const gameData = {};
  for (const order of orders) {
    const p = order.product;
    if (!p?.gameName) continue;
    if (!gameData[p.gameName]) gameData[p.gameName] = { count: 0, titles: new Set(), serviceTypes: new Set() };
    gameData[p.gameName].count++;
    if (p.title)       gameData[p.gameName].titles.add(p.title);
    if (p.serviceType) gameData[p.gameName].serviceTypes.add(p.serviceType);
  }

  const totalOrders = orders.length;
  const sortedGames = Object.entries(gameData)
    .map(([game, data]) => ({ game, count: data.count }))
    .sort((a, b) => b.count - a.count);

  // Step 2: Proportional slot allocation
  const slotAllocation = {};
  let allocated = 0;
  for (const { game, count } of sortedGames) {
    const slots = Math.max(1, Math.round((count / totalOrders) * limit));
    slotAllocation[game] = slots;
    allocated += slots;
  }
  while (allocated > limit) {
    const smallest = sortedGames[sortedGames.length - 1].game;
    if (slotAllocation[smallest] > 1) { slotAllocation[smallest]--; allocated--; }
    else break;
  }
  while (allocated < limit) {
    slotAllocation[sortedGames[0].game]++;
    allocated++;
  }

  const explanation = {
    strategy: 'per_game_vector',
    steps: [
      {
        step: 1,
        title: 'Analyze Purchase History',
        detail: `Queried last 200 orders, grouped by game`,
        result: sortedGames.map(g => `${g.game}: ${g.count}`).join(', '),
      },
      {
        step: 2,
        title: 'Allocate Slots Proportionally',
        detail: `${limit} slots distributed by purchase frequency`,
        result: Object.entries(slotAllocation).map(([g, s]) => `${g}: ${s} slots`).join(', '),
      },
    ],
    purchasedGames: Object.fromEntries(sortedGames.map(g => [g.game, g.count])),
    slotAllocation,
    totalOrders,
  };

  // Step 3: Generate per-game embeddings in one batch call to Voyage AI
  const gameNames = sortedGames.map(g => g.game);
  const queryTexts = gameNames.map(game => {
    const d = gameData[game];
    const titles = Array.from(d.titles).slice(0, 5).join(', ');
    const types  = Array.from(d.serviceTypes).join(', ');
    return `${game} ${types} ${titles}`.substring(0, 500);
  });

  const embeddings = await generateEmbeddings(queryTexts, 'query');
  const validGames = [];
  for (let i = 0; i < gameNames.length; i++) {
    if (embeddings[i] && embeddings[i].length > 0) {
      validGames.push({ game: gameNames[i], embedding: embeddings[i], slots: slotAllocation[gameNames[i]] });
    }
  }

  explanation.steps.push({
    step: 3,
    title: 'Generate Per-Game Embeddings (Voyage AI)',
    detail: `Sent ${validGames.length} game profile texts → got ${validGames.length} 1024-dim vectors`,
    result: validGames.map(g => g.game).join(', '),
  });

  if (validGames.length === 0) {
    explanation.strategy = 'fallback';
    const fallback = await Product.aggregate([
      { $match: { gameName: { $in: gameNames } } },
      { $sort: { sold: -1 } },
      { $limit: limit },
      { $project: { _id: 1, title: 1, price: 1, gameName: 1, serviceType: 1, imageUrl: 1, sellerName: 1 } },
    ]);
    explanation.steps.push({ step: 4, title: 'Fallback', detail: 'Embedding failed, using popularity sort' });
    return { products: fallback, explanation, executionTimeMs: Date.now() - startTime };
  }

  // Step 4: Parallel $vectorSearch per game
  const searchPromises = validGames.map(({ game, embedding, slots }) =>
    Product.aggregate([
      { $vectorSearch: { index: 'vector_index', path: 'embedding', queryVector: embedding, numCandidates: 200, limit: 50 } },
      { $addFields: { score: { $meta: 'vectorSearchScore' } } },
      { $match: { gameName: game } },
      { $limit: slots },
      { $project: { _id: 1, title: 1, price: 1, gameName: 1, serviceType: 1, imageUrl: 1, sellerName: 1, score: 1 } },
    ])
  );

  const perGameResults = await Promise.all(searchPromises);
  const combined = [];
  const breakdown = [];
  for (let i = 0; i < validGames.length; i++) {
    combined.push(...perGameResults[i]);
    breakdown.push(`${validGames[i].game}: ${perGameResults[i].length}`);
  }

  explanation.steps.push({
    step: 4,
    title: `$vectorSearch Per Game (${validGames.length} parallel queries)`,
    detail: 'Each query uses a game-specific embedding + gameName post-filter',
    result: breakdown.join(', '),
  });

  return {
    products: combined.slice(0, limit),
    explanation,
    executionTimeMs: Date.now() - startTime,
  };
}

// ---------------------------------------------------------------------------
// 2. Item-Based Recommendations — "More Like This"
// ---------------------------------------------------------------------------

/**
 * @param {string} productId — MongoDB ObjectId of the source product
 * @param {number} limit     — how many similar items (default 6)
 */
async function getSimilarProducts(productId, limit = 6) {
  const startTime = Date.now();
  const Product = getProduct();

  const sourceProduct = await Product.findById(productId).lean();
  if (!sourceProduct) throw new Error('Product not found');

  let similarProducts = [];
  let searchType = 'fallback';

  // Try $vectorSearch using the product's own embedding
  if (sourceProduct.embedding && sourceProduct.embedding.length > 0) {
    try {
      similarProducts = await Product.aggregate([
        { $vectorSearch: { index: 'vector_index', path: 'embedding', queryVector: sourceProduct.embedding, numCandidates: 100, limit: limit + 1 } },
        { $match: { _id: { $ne: sourceProduct._id } } },
        { $addFields: { similarityScore: { $meta: 'vectorSearchScore' } } },
        { $project: { embedding: 0 } },
      ]);
      searchType = 'vector';
    } catch (err) {
      console.warn('Vector search failed, using fallback:', err.message);
    }
  }

  // Fallback: same game + service type, sorted by popularity
  if (similarProducts.length === 0) {
    similarProducts = await Product.find({
      _id:         { $ne: sourceProduct._id },
      gameName:    sourceProduct.gameName,
      serviceType: sourceProduct.serviceType,
    })
      .sort({ sold: -1 })
      .limit(limit)
      .select('-embedding')
      .lean();
  }

  return {
    products: similarProducts.slice(0, limit),
    sourceProduct: { _id: sourceProduct._id, title: sourceProduct.title, gameName: sourceProduct.gameName },
    searchType,
    executionTimeMs: Date.now() - startTime,
  };
}

// ---------------------------------------------------------------------------
// 3. Fallback — Popular Items (no user history)
// ---------------------------------------------------------------------------

/**
 * Top seller per game category — like SQL window functions but in one pass.
 * @param {number} limit
 */
async function getPopularRecommendations(limit = 12) {
  const Product = getProduct();
  const startTime = Date.now();

  const products = await Product.aggregate([
    { $sort: { sold: -1, rating: -1 } },
    { $group: { _id: '$gameName', topItem: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$topItem' } },
    { $project: { embedding: 0 } },
    { $limit: limit },
  ]);

  return {
    products,
    type: 'popular',
    reason: 'Top sellers across all games',
    executionTimeMs: Date.now() - startTime,
  };
}

module.exports = {
  getProfileRecommendations,
  getSimilarProducts,
  getPopularRecommendations,
};
