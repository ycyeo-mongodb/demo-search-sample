/**
 * Mongoose Schema — FAQ Article with Translation Cache
 *
 * The same collection stores BOTH original articles AND cached translations.
 * sourceArticleId: null  → original English article
 * sourceArticleId: <id>  → cached translation (links to the English original)
 *
 * Compound index { sourceArticleId: 1, language: 1 } enables fast lookups:
 * "does a Japanese translation of article X already exist?"
 *
 * Vector Search Index (create in Atlas UI):
 * {
 *   "name": "faq_vector_index",
 *   "type": "vectorSearch",
 *   "definition": {
 *     "fields": [
 *       { "type": "vector", "path": "embedding", "numDimensions": 1024, "similarity": "cosine" },
 *       { "type": "filter", "path": "language" },
 *       { "type": "filter", "path": "category" }
 *     ]
 *   }
 * }
 */

const mongoose = require('mongoose');
const { Schema } = mongoose;

const FaqArticleSchema = new Schema(
  {
    title: { type: String, required: true },
    content: { type: String, required: true },
    language: { type: String, required: true },
    category: { type: String },
    embedding: { type: [Number], select: false },
    sourceArticleId: { type: Schema.Types.ObjectId, ref: 'FaqArticle', default: null },
  },
  { timestamps: true }
);

// Fast lookup: "is there a cached JA translation for article X?"
FaqArticleSchema.index({ sourceArticleId: 1, language: 1 });

const FaqArticle =
  mongoose.models.FaqArticle ||
  mongoose.model('FaqArticle', FaqArticleSchema);

module.exports = FaqArticle;
