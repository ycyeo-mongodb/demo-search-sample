/**
 * MongoDB Atlas Vector Search — Multilingual FAQ Search
 *
 * Features:
 * - $vectorSearch with Voyage AI multilingual embeddings (voyage-4-large, 1024 dims)
 * - Language detection (CJK, Cyrillic, Arabic, Devanagari, Latin-script via stopwords)
 * - Translate-on-demand caching: Amazon Translate → store in MongoDB → instant reuse
 * - Application-level highlighting (fuzzy/stem for English, bigram for CJK, token for others)
 *
 * Dependencies: mongoose, @aws-sdk/client-translate
 * External APIs: Voyage AI (ai.mongodb.com), Amazon Translate
 */

const { TranslateClient, TranslateTextCommand } = require('@aws-sdk/client-translate');

// ═══════════════════════════════════════════════════════════════
// AMAZON TRANSLATE — on-demand translation service
// ═══════════════════════════════════════════════════════════════

let translateClient = null;

function getTranslateClient() {
  if (translateClient) return translateClient;
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) return null;
  try {
    const config = { region: process.env.AWS_REGION || 'us-east-1' };
    if (process.env.AWS_SESSION_TOKEN) {
      config.credentials = {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        sessionToken: process.env.AWS_SESSION_TOKEN,
      };
    }
    translateClient = new TranslateClient(config);
    return translateClient;
  } catch {
    return null;
  }
}

async function translateText(text, sourceLang, targetLang) {
  const client = getTranslateClient();
  if (!client) return null;
  try {
    const command = new TranslateTextCommand({
      Text: text,
      SourceLanguageCode: sourceLang,
      TargetLanguageCode: targetLang,
    });
    const result = await client.send(command);
    return result.TranslatedText || null;
  } catch (err) {
    console.warn(`[FAQ] Amazon Translate (${sourceLang}→${targetLang}) failed:`, err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════
// LANGUAGE DETECTION
//
// Three strategies:
// 1. Unicode character ranges — instant detection for non-Latin scripts
// 2. Token-based stopword matching — for Latin-script languages
// 3. Diacritics — distinctive characters for Vietnamese, German, etc.
//
// Extensible: Voyage AI supports 100+ languages for vector search.
// Amazon Translate supports 75 languages. Adding a new language
// to detection is one line (Unicode range) or one stopword set.
// ═══════════════════════════════════════════════════════════════

const INDONESIAN_MARKERS = new Set([
  'bagaimana','cara','mengapa','kenapa','apa','dimana','kapan','siapa',
  'saya','aku','kamu','anda','dia','mereka','kami','kita',
  'untuk','dari','dengan','yang','ini','itu','tidak','bisa',
  'mau','sudah','belum','akan','harus','boleh','perlu',
  'akun','uang','bayar','harga','beli','jual','kirim',
  'tolong','mohon','terima','kasih','maaf',
]);

const MALAY_MARKERS = new Set([
  'macam','mana','awak','encik','puan','boleh','hendak','sahaja',
  'tidak','sudah','belum','nak','sini','situ','rumah',
]);

function detectQueryLanguage(text) {
  // Script-based detection (non-Latin) — one character is enough
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(text)) return { code: 'ja', label: 'Japanese', script: 'cjk' };
  if (/[\u4e00-\u9fff]/.test(text)) return { code: 'zh', label: 'Chinese', script: 'cjk' };
  if (/[\u0e00-\u0e7f]/.test(text)) return { code: 'th', label: 'Thai', script: 'cjk' };
  if (/[\uac00-\ud7af]/.test(text)) return { code: 'ko', label: 'Korean', script: 'cjk' };
  if (/[\u0400-\u04ff]/.test(text)) return { code: 'ru', label: 'Russian', script: 'space-delimited' };
  if (/[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/.test(text)) return { code: 'ar', label: 'Arabic', script: 'space-delimited' };
  if (/[\u0900-\u097f]/.test(text)) return { code: 'hi', label: 'Hindi', script: 'space-delimited' };
  if (/[\u0980-\u09ff]/.test(text)) return { code: 'bn', label: 'Bengali', script: 'space-delimited' };
  if (/[\u0a80-\u0aff]/.test(text)) return { code: 'gu', label: 'Gujarati', script: 'space-delimited' };
  if (/[\u0c80-\u0cff]/.test(text)) return { code: 'kn', label: 'Kannada', script: 'space-delimited' };
  if (/[\u0b80-\u0bff]/.test(text)) return { code: 'ta', label: 'Tamil', script: 'space-delimited' };
  if (/[\u0c00-\u0c7f]/.test(text)) return { code: 'te', label: 'Telugu', script: 'space-delimited' };
  if (/[\u1000-\u109f]/.test(text)) return { code: 'my', label: 'Burmese', script: 'space-delimited' };
  if (/[\u1780-\u17ff]/.test(text)) return { code: 'km', label: 'Khmer', script: 'space-delimited' };
  if (/[\u10a0-\u10ff]/.test(text)) return { code: 'ka', label: 'Georgian', script: 'space-delimited' };
  if (/[\u0530-\u058f]/.test(text)) return { code: 'hy', label: 'Armenian', script: 'space-delimited' };
  if (/[\u0e80-\u0eff]/.test(text)) return { code: 'lo', label: 'Lao', script: 'space-delimited' };
  if (/[\u0590-\u05ff\ufb1d-\ufb4f]/.test(text)) return { code: 'he', label: 'Hebrew', script: 'space-delimited' };

  // Latin-script detection via token matching (avoids JS \b issues with accented chars)
  const tokens = text.toLowerCase().split(/[\s,.;:!?¿¡]+/).filter(Boolean);
  const countMatches = (markers) => tokens.filter((w) => markers.has(w)).length;

  const idScore = countMatches(INDONESIAN_MARKERS);
  const msScore = countMatches(MALAY_MARKERS);
  if (idScore >= 1 || msScore >= 1) {
    if (msScore > idScore) return { code: 'ms', label: 'Malay', script: 'latin' };
    return { code: 'id', label: 'Indonesian', script: 'latin' };
  }

  const VI_TOKENS = new Set(['và','của','một','không','có','này','được','cho','với','những','các','rất','tôi','bạn','đã','sẽ','quên','mật','khẩu','là','từ','trong','đến','như','hay','nhưng','cũng','nếu','hoặc','làm','thế','nào','để']);
  if (/[ơưăđ]/.test(text) || /[ắằẳẵặấầẩẫậốồổỗộứừửữự]/.test(text) || countMatches(VI_TOKENS) >= 2) {
    return { code: 'vi', label: 'Vietnamese', script: 'latin' };
  }

  const DE_TOKENS = new Set(['der','die','das','ein','eine','ist','sind','für','mit','auf','wie','aber','auch','sehr','und','oder','nicht','ich','wir','sie']);
  if (/[ß]/.test(text) || (/[äöü]/.test(text) && countMatches(DE_TOKENS) >= 1) || countMatches(DE_TOKENS) >= 2) {
    return { code: 'de', label: 'German', script: 'latin' };
  }

  const FR_TOKENS = new Set(['le','la','les','un','une','des','est','sont','pour','avec','dans','que','qui','nous','vous','ils','elles','cette','mais','aussi','très','comment','obtenir']);
  if (/[œæ]/.test(text) || (/[àâçéèêëïîôùûüÿ]/.test(text) && countMatches(FR_TOKENS) >= 1) || countMatches(FR_TOKENS) >= 2) {
    return { code: 'fr', label: 'French', script: 'latin' };
  }

  const ES_TOKENS = new Set(['el','los','las','una','unos','unas','es','son','para','con','como','que','esto','pero','también','muy','por','cómo','obtener','reembolso']);
  if (/[ñ¿¡]/.test(text) || countMatches(ES_TOKENS) >= 2) {
    return { code: 'es', label: 'Spanish', script: 'latin' };
  }

  const PT_TOKENS = new Set(['uma','umas','uns','são','para','com','como','isso','mas','também','muito','por','não','este','esta','reembolso']);
  if (/[ãõ]/.test(text) || countMatches(PT_TOKENS) >= 2) {
    return { code: 'pt', label: 'Portuguese', script: 'latin' };
  }

  return null; // English fallback
}

// ═══════════════════════════════════════════════════════════════
// HIGHLIGHTING — application-level term matching
// ═══════════════════════════════════════════════════════════════

const STOP_WORDS = new Set([
  'a','an','the','is','are','was','were','be','been','being','have','has','had',
  'do','does','did','will','would','could','should','may','might','shall','can',
  'to','of','in','for','on','with','at','by','from','as','into','through','during',
  'before','after','above','below','between','out','off','over','under','again',
  'further','then','once','here','there','when','where','why','how','all','each',
  'every','both','few','more','most','other','some','such','no','nor','not','only',
  'own','same','so','than','too','very','just','because','but','and','or','if','while',
  'about','up','it','its','i','me','my','we','our','you','your','he','him','his',
  'she','her','they','them','their','this','that','these','those','what','which','who',
]);

const COMMON_PREFIXES = ['un','re','dis','pre','mis','over','under','out','non'];

// Damerau-Levenshtein: transpositions of adjacent chars count as 1 edit
// "frozen" ↔ "forzen" (r↔o swap) = distance 1, not 2
function editDistance(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (Math.abs(a.length - b.length) > 2) return 3;

  const matrix = [];
  for (let i = 0; i <= a.length; i++) matrix[i] = [i];
  for (let j = 0; j <= b.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + cost);
      }
    }
  }
  return matrix[a.length][b.length];
}

function stripPrefix(word) {
  for (const p of COMMON_PREFIXES) {
    if (word.startsWith(p) && word.length - p.length >= 3) return word.slice(p.length);
  }
  return word;
}

function getStem(word) {
  let w = word.toLowerCase();
  if (w.length <= 3) return w;
  const suffixes = ['tion','sion','ment','ness','able','ible','ence','ance','ious','eous','ting','ated','ized','ling','ally','ful','less','ing','ies','ied','ous','ive','ise','ize','ate','ent','ant','est','ery','ory','ure','age','ers','ens','als','ed','er','ly','es','al','en','ty','ry','ar'];
  for (const s of suffixes) {
    if (w.endsWith(s) && w.length - s.length >= 3) { w = w.slice(0, w.length - s.length); break; }
  }
  return w;
}

function isHighlightMatch(wordLower, wordStem, queryLower, queryStems) {
  if (queryLower.includes(wordLower)) return true;
  if (STOP_WORDS.has(wordLower)) return false;

  if (wordStem.length >= 3 && queryStems.some((qs) =>
    qs.length >= 3 && (wordStem === qs || wordStem.startsWith(qs) || qs.startsWith(wordStem))
  )) return true;

  if (wordLower.length >= 4) {
    for (const qt of queryLower) {
      if (qt.length >= 4 && editDistance(wordLower, qt) <= 1) return true;
    }
    for (const qs of queryStems) {
      if (qs.length >= 3 && wordStem.length >= 3 && editDistance(wordStem, qs) <= 1) return true;
    }
  }

  const wordBase = stripPrefix(wordLower);
  const wordBaseStem = getStem(wordBase);
  if (wordBase !== wordLower && wordBaseStem.length >= 3) {
    if (queryStems.some((qs) =>
      qs.length >= 3 && (wordBaseStem === qs || wordBaseStem.startsWith(qs) || qs.startsWith(wordBaseStem))
    )) return true;
    for (const qt of queryLower) {
      if (qt.length >= 4 && editDistance(wordBase, qt) <= 1) return true;
    }
    for (const qs of queryStems) {
      if (qs.length >= 3 && editDistance(wordBaseStem, qs) <= 1) return true;
    }
  }
  return false;
}

function semanticHighlight(text, queryTerms) {
  if (queryTerms.length === 0) return text;
  const queryStems = queryTerms.map(getStem);
  const queryLower = queryTerms.map((t) => t.toLowerCase());
  const wordPattern = /\b[a-zA-Z'-]+\b/g;
  let result = '';
  let lastIndex = 0;
  let match;
  while ((match = wordPattern.exec(text)) !== null) {
    const word = match[0];
    const start = match.index;
    result += text.slice(lastIndex, start);
    if (isHighlightMatch(word.toLowerCase(), getStem(word.toLowerCase()), queryLower, queryStems)) {
      result += `<mark>${word}</mark>`;
    } else {
      result += word;
    }
    lastIndex = start + word.length;
  }
  result += text.slice(lastIndex);
  return result;
}

function extractQueryTerms(query) {
  return query.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

// ── CJK / Foreign language highlighting ──

const LANG_PARTICLES = {
  ja: /[はをのがにでともかへやけどばなりよねさえまでしかだけほど]/g,
  zh: /[的了在是我他她它们你这那个也不都有人大中上下之和与或但因为所以如果]/g,
  th: /[ที่จะได้ไม่มีเป็นกับและก็คือ]/g,
  ko: /[은는이가을를에서도와과의로]/g,
};

const LANG_STOPWORDS = {
  ru: new Set(['и','в','на','с','по','для','не','что','это','как','из','но','а','о','к','от','до','за','же','ли','бы','все','он','она','они','мы','вы','я','мне','его','её','их','так','то','или','ещё']),
  ar: new Set(['في','من','على','إلى','عن','مع','هذا','هذه','ذلك','تلك','هو','هي','هم','نحن','أنت','أنا','لا','ما','كل','كان','قد','لم','لن','أن','إن','التي','الذي','هل']),
  hi: new Set(['और','का','की','के','है','हैं','में','को','से','पर','ने','यह','वह','कि','हो','था','थी','थे','या','भी','एक','इस','उस','कर','लिए','जो','तो','अपने','कोई']),
  id: new Set(['dan','di','yang','untuk','dengan','dari','ini','itu','tidak','ada','pada','ke','akan','sudah','telah','bisa','juga','saya','anda','mereka','kami','kita','atau','tetapi','karena','jika','bagaimana','apa','siapa']),
  ms: new Set(['dan','di','yang','untuk','dengan','dari','ini','itu','tidak','ada','pada','ke','akan','sudah','boleh','juga','saya','anda','mereka','kami','kita','atau','tetapi','kerana']),
  fr: new Set(['le','la','les','un','une','des','de','du','est','sont','pour','avec','dans','que','qui','ne','pas','ce','cette','ces','nous','vous','ils','elles','mais','ou','et','en','au','aux','son','sa','ses']),
  es: new Set(['el','la','los','las','un','una','unos','unas','de','del','en','es','son','para','con','por','como','que','no','se','su','sus','al','pero','más','muy','este','esta','esto']),
  pt: new Set(['o','a','os','as','um','uma','uns','umas','de','do','da','em','no','na','é','são','para','com','por','como','que','não','se','seu','sua','mas','mais','muito','este','esta']),
  de: new Set(['der','die','das','ein','eine','und','oder','ist','sind','für','mit','auf','in','von','zu','an','bei','nach','über','aber','auch','als','wie','so','ich','wir','sie','es','nicht','kein','haben','werden']),
  vi: new Set(['và','của','một','không','có','này','được','cho','với','những','các','rất','tôi','bạn','đã','sẽ','là','từ','trên','trong','đến','như','hay','nhưng','cũng','nếu','hoặc']),
  bn: new Set(['এবং','এ','এই','ও','তা','তার','কিন্তু','জন্য','থেকে','সাথে','হয়','করা','যে','না','আমি','আপনি','তারা','আমরা']),
  he: new Set(['של','על','את','זה','זו','אם','לא','כל','היה','עם','אני','הוא','היא','הם','אנחנו','אתה','מה','איך','גם','או','כי','אבל']),
};

function extractForeignTerms(query, lang) {
  if (lang.script === 'cjk') return extractCjkTerms(query, lang.code);
  const stopwords = LANG_STOPWORDS[lang.code] || new Set();
  const words = query.split(/[\s,.;:!?؟،。！？]+/).map((w) => w.trim())
    .filter((w) => w.length >= 2 && !stopwords.has(w.toLowerCase()));
  const all = Array.from(new Set(words));
  all.sort((a, b) => b.length - a.length);
  return all;
}

function extractCjkTerms(query, langCode) {
  const particles = LANG_PARTICLES[langCode];
  let cleaned = query;
  if (particles) cleaned = query.replace(particles, ' ');
  const terms = cleaned.split(/[\s,.;:!?、。！？，；：]+/).map((t) => t.trim()).filter((t) => t.length >= 1);
  const bigrams = [];
  for (const term of terms) {
    if (term.length >= 4) {
      for (let i = 0; i < term.length - 1; i++) bigrams.push(term.slice(i, i + 2));
    }
  }
  const all = Array.from(new Set([...terms, ...bigrams]));
  all.sort((a, b) => b.length - a.length);
  return all;
}

function foreignHighlight(text, terms, lang) {
  if (terms.length === 0 || !text) return text;
  const highlights = [];
  const isLatinOrSpaceDelimited = lang.script !== 'cjk';
  const textLower = isLatinOrSpaceDelimited ? text.toLowerCase() : text;
  for (const term of terms) {
    if (term.length < 1) continue;
    const termSearch = isLatinOrSpaceDelimited ? term.toLowerCase() : term;
    let searchFrom = 0;
    while (searchFrom < textLower.length) {
      const idx = textLower.indexOf(termSearch, searchFrom);
      if (idx === -1) break;
      highlights.push([idx, idx + term.length]);
      searchFrom = idx + 1;
    }
  }
  if (highlights.length === 0) return text;
  highlights.sort((a, b) => a[0] - b[0]);
  const merged = [highlights[0]];
  for (let i = 1; i < highlights.length; i++) {
    const last = merged[merged.length - 1];
    if (highlights[i][0] <= last[1]) { last[1] = Math.max(last[1], highlights[i][1]); }
    else { merged.push(highlights[i]); }
  }
  let result = '';
  let pos = 0;
  for (const [start, end] of merged) {
    result += text.slice(pos, start);
    result += `<mark>${text.slice(start, end)}</mark>`;
    pos = end;
  }
  result += text.slice(pos);
  return result;
}

// ═══════════════════════════════════════════════════════════════
// MAIN SEARCH HANDLER
//
// Flow:
// 1. Detect query language
// 2. Run $vectorSearch cross-language (Voyage AI is multilingual)
// 3. If non-English query → for each English result:
//    a. Check MongoDB for cached translation (sourceArticleId + language)
//    b. Cache HIT  → use stored translation
//    c. Cache MISS → translate via Amazon Translate → store in MongoDB
// 4. Apply highlighting and return results in the user's language
// ═══════════════════════════════════════════════════════════════

async function handleFaqSearch(searchQuery, FaqArticle, generateQueryEmbedding) {
  const startTime = Date.now();
  const detectedLang = detectQueryLanguage(searchQuery);

  // Step 1: Generate embedding via Voyage AI (any language)
  const embedding = await generateQueryEmbedding(searchQuery);
  if (!embedding || embedding.length === 0) {
    return { results: [], searchQuery, error: 'Failed to generate query embedding' };
  }
  const embeddingTimeMs = Date.now() - startTime;

  // Step 2: MongoDB $vectorSearch — cosine similarity against faq_vector_index
  const pipeline = [
    {
      $vectorSearch: {
        index: 'faq_vector_index',
        path: 'embedding',
        queryVector: embedding,
        numCandidates: 100,
        limit: 10,
      },
    },
    {
      $project: {
        title: 1,
        content: 1,
        language: 1,
        category: 1,
        score: { $meta: 'vectorSearchScore' },
      },
    },
  ];

  const rawResults = await FaqArticle.aggregate(pipeline);
  const queryTimeMs = Date.now() - startTime;

  // Step 3: If non-English, translate results on demand and cache
  const translationStats = { cached: 0, translated: 0, failed: 0 };
  let finalResults;

  if (detectedLang && rawResults.length > 0) {
    finalResults = await translateAndCacheResults(rawResults, detectedLang.code, translationStats, FaqArticle);

    const foreignTerms = extractForeignTerms(searchQuery, detectedLang);
    for (const r of finalResults) {
      r.title = foreignHighlight(r.title, foreignTerms, detectedLang);
      r.content = foreignHighlight(r.content, foreignTerms, detectedLang);
    }
  } else {
    const highlightTerms = extractQueryTerms(searchQuery);
    finalResults = rawResults.map((doc) => ({
      _id: doc._id,
      title: semanticHighlight(doc.title, highlightTerms),
      content: semanticHighlight(doc.content, highlightTerms),
      language: doc.language,
      category: doc.category,
      score: doc.score,
    }));
  }

  return {
    results: finalResults,
    searchQuery,
    mode: 'vector',
    highlightTerms: detectedLang
      ? extractForeignTerms(searchQuery, detectedLang)
      : extractQueryTerms(searchQuery),
    executionTimeMs: Date.now() - startTime,
    detectedLanguage: detectedLang,
    translationStats: detectedLang ? translationStats : null,
    debugQuery: {
      inputQuery: searchQuery,
      detectedLanguage: detectedLang?.label || 'English',
      embeddingModel: 'voyage-4-large',
      embeddingDimensions: embedding.length,
      embeddingTimeMs,
      mongoQueryTimeMs: queryTimeMs - embeddingTimeMs,
      collection: 'faqarticles',
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// TRANSLATE-ON-DEMAND + CACHE IN MONGODB
//
// For each English result:
// 1. Batch query: find all cached translations for these article IDs + target language
// 2. Cache HIT  → use stored version (cost: $0, ~1ms)
// 3. Cache MISS → Amazon Translate EN→target → insert into MongoDB → use
// 4. Fire-and-forget: persist new translations asynchronously
// ═══════════════════════════════════════════════════════════════

async function translateAndCacheResults(rawResults, targetLang, stats, FaqArticle) {
  const sourceIds = rawResults.map((doc) => doc._id);

  const cachedTranslations = await FaqArticle.find({
    sourceArticleId: { $in: sourceIds },
    language: targetLang,
  }).lean();

  const cacheMap = new Map();
  for (const cached of cachedTranslations) {
    if (cached.sourceArticleId) {
      cacheMap.set(cached.sourceArticleId.toString(), {
        title: cached.title,
        content: cached.content,
      });
    }
  }

  const results = [];
  const toInsert = [];

  for (const doc of rawResults) {
    const docId = doc._id.toString();
    const cached = cacheMap.get(docId);

    if (cached) {
      stats.cached++;
      results.push({
        _id: doc._id,
        title: cached.title,
        content: cached.content,
        language: targetLang,
        category: doc.category,
        score: doc.score,
        translationSource: 'cache',
      });
    } else {
      const translatedTitle = await translateText(doc.title, 'en', targetLang);
      const translatedContent = await translateText(doc.content, 'en', targetLang);

      if (translatedTitle && translatedContent) {
        stats.translated++;
        results.push({
          _id: doc._id,
          title: translatedTitle,
          content: translatedContent,
          language: targetLang,
          category: doc.category,
          score: doc.score,
          translationSource: 'live',
        });
        toInsert.push({
          title: translatedTitle,
          content: translatedContent,
          language: targetLang,
          category: doc.category,
          sourceArticleId: doc._id,
        });
      } else {
        stats.failed++;
        results.push({
          _id: doc._id,
          title: doc.title,
          content: doc.content,
          language: 'en',
          category: doc.category,
          score: doc.score,
          translationSource: 'fallback-english',
        });
      }
    }
  }

  // Persist new translations (fire-and-forget)
  if (toInsert.length > 0) {
    FaqArticle.insertMany(toInsert, { ordered: false })
      .then((docs) => console.log(`[FAQ] Cached ${docs.length} new ${targetLang} translations`))
      .catch((err) => console.warn('[FAQ] Error caching translations:', err.message));
  }

  return results;
}

module.exports = {
  detectQueryLanguage,
  handleFaqSearch,
  translateAndCacheResults,
  semanticHighlight,
  foreignHighlight,
  extractQueryTerms,
  extractForeignTerms,
  extractCjkTerms,
};
