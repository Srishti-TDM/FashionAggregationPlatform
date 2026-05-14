const path = require("path");

const Database = require("better-sqlite3");
const OpenAI = require("openai");

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY.");
  process.exit(1);
}

const db = new Database(path.join(__dirname, "../../data/products.db"));

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return -1;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return -1;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function normalizeText(value) {
  return (value || "").toLowerCase().trim();
}

function splitColorTokens(colorValue) {
  return normalizeText(colorValue)
    .split("|")[0]
    .split("/")
    .map(x => x.trim())
    .filter(Boolean);
}

function buildSearchText(product) {
  return [
    product.brand || "",
    product.product_name || "",
    product.category ? `category: ${product.category}` : "",
    product.color ? `color: ${product.color}` : "",
    product.price_text ? `price: ${product.price_text}` : ""
  ]
    .filter(Boolean)
    .join(" | ");
}

function extractQueryFilters(query) {
  const q = normalizeText(query);

  const colors = [
    "black", "white", "red", "blue", "green", "yellow", "pink",
    "beige", "brown", "gray", "grey", "burgundy", "navy", "cream",
    "ivory", "gold", "silver", "orange", "purple", "ecru"
  ];

  const keywords = [
    "satin", "linen", "lace", "slip", "halter", "strappy", "mini", "midi",
    "maxi", "bodycon", "floral", "polka", "dot", "striped", "stripe",
    "embroidered", "sequin", "denim", "cargo", "wide-leg", "wide", "leg"
  ];

  let color = null;
  for (const c of colors) {
    if (q.includes(c)) {
      color = c;
      break;
    }
  }

  let category = null;
  if (q.includes("dress")) category = "dresses";
  else if (q.includes("pant") || q.includes("trouser")) category = "pants";
  else if (q.includes("skirt")) category = "skirts";
  else if (q.includes("jacket")) category = "jackets";
  else if (q.includes("top") || q.includes("shirt") || q.includes("blouse")) category = "tops";

  const styleTokens = keywords.filter(k => q.includes(k));

  return { color, category, styleTokens };
}

function extractStyleTokens(product) {
  const haystack = [
    product.product_name || "",
    product.color || "",
    product.category || ""
  ].join(" ").toLowerCase();

  const keywords = [
    "satin", "linen", "lace", "slip", "halter", "strappy", "mini", "midi",
    "maxi", "bodycon", "floral", "polka", "dot", "striped", "stripe",
    "embroidered", "sequin", "denim", "cargo", "wide-leg", "wide", "leg"
  ];

  return keywords.filter(k => haystack.includes(k));
}

function jaccardOverlap(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }

  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

function colorMatchLevel(product, requestedColor) {
  if (!requestedColor) return 0;

  const tokens = splitColorTokens(product.color);
  if (!tokens.length) return -1;
  if (tokens.length === 1 && tokens[0] === requestedColor) return 3;
  if (tokens[0] === requestedColor) return 2;
  if (tokens.includes(requestedColor)) return 1;
  return 0;
}

function queryRelevanceScore(product, queryEmbedding, filters) {
  const semantic = cosineSimilarity(queryEmbedding, product.embedding);

  let boost = 0;

  if (filters.category && normalizeText(product.category) === filters.category) {
    boost += 0.12;
  }

  if (filters.color) {
    const colorLevel = colorMatchLevel(product, filters.color);
    if (colorLevel === 3) boost += 0.25;
    else if (colorLevel === 2) boost += 0.14;
    else if (colorLevel === 1) boost += 0.06;
    else if (colorLevel === 0) boost -= 0.15;
    else if (colorLevel === -1) boost -= 0.05;
  }

  const productTokens = extractStyleTokens(product);
  const tokenOverlap = filters.styleTokens.filter(t => productTokens.includes(t)).length;
  boost += tokenOverlap * 0.06;

  return {
    semantic,
    boost,
    total: semantic + boost
  };
}

function pairSimilarity(a, b, filters) {
  if (a.brand === b.brand) return -1;
  if (normalizeText(a.category) !== normalizeText(b.category)) return -1;

  const semantic = cosineSimilarity(a.embedding, b.embedding);

  const tokensA = extractStyleTokens(a);
  const tokensB = extractStyleTokens(b);
  const styleOverlap = jaccardOverlap(tokensA, tokensB);

  const colorsA = splitColorTokens(a.color);
  const colorsB = splitColorTokens(b.color);
  const colorOverlap = jaccardOverlap(colorsA, colorsB);

  let score = semantic;
  score += styleOverlap * 0.22;
  score += colorOverlap * 0.12;

  // Query-specific requirements
  if (filters.color) {
    const levelA = colorMatchLevel(a, filters.color);
    const levelB = colorMatchLevel(b, filters.color);

    if (levelA <= 0 || levelB <= 0) {
      score -= 0.25;
    } else {
      score += 0.08;
    }
  }

  if (filters.styleTokens.length) {
    const overlapWithQueryA = filters.styleTokens.filter(t => tokensA.includes(t)).length;
    const overlapWithQueryB = filters.styleTokens.filter(t => tokensB.includes(t)).length;

    if (overlapWithQueryA === 0 || overlapWithQueryB === 0) {
      score -= 0.18;
    } else {
      score += 0.08 * Math.min(overlapWithQueryA, overlapWithQueryB);
    }
  }

  // Penalize absurd price jumps a little, but not too much
  const minPrice = Math.min(a.price || 0, b.price || 0);
  const maxPrice = Math.max(a.price || 0, b.price || 0);
  if (minPrice > 0 && maxPrice / minPrice > 4) {
    score -= 0.05;
  }

  return score;
}

async function getEmbedding(text) {
  const response = await client.embeddings.create({
    model: "text-embedding-3-small",
    input: text,
  });

  return Array.from(response.data[0].embedding);
}

async function main() {
  const query = process.argv.slice(2).join(" ").trim();

  if (!query) {
    console.log('Usage: node find-duplicates.js "black satin dress"');
    process.exit(1);
  }

  const filters = extractQueryFilters(query);
  const queryEmbedding = await getEmbedding(query);

  const rows = db.prepare(`
    SELECT
      id,
      brand,
      product_name,
      price,
      price_text,
      color,
      category,
      product_url
    FROM products
    WHERE product_name IS NOT NULL
      AND price IS NOT NULL
      AND brand IS NOT NULL
  `).all();

  const products = [];
  for (const row of rows) {
    const embedding = await getEmbedding(buildSearchText(row));
    products.push({
      ...row,
      embedding
    });
  }

  // Step 1: retrieve query-relevant candidates
  let candidates = products.map(product => {
    const relevance = queryRelevanceScore(product, queryEmbedding, filters);
    return {
      ...product,
      querySemantic: relevance.semantic,
      queryBoost: relevance.boost,
      queryScore: relevance.total
    };
  });

  candidates.sort((a, b) => b.queryScore - a.queryScore);
  candidates = candidates.slice(0, 40);

  console.log("\nTop query matches:\n");
  console.table(
    candidates.slice(0, 10).map(item => ({
      brand: item.brand,
      product_name: item.product_name,
      query_score: Number(item.queryScore.toFixed(4)),
      price: item.price,
      category: item.category,
      color: item.color,
      product_url: item.product_url
    }))
  );

  // Step 2: compare candidates pairwise across brands
  const pairs = [];

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i];
      const b = candidates[j];

      if (a.brand === b.brand) continue;

      const similarity = pairSimilarity(a, b, filters);
      if (similarity < 0.62) continue;

      let expensive = a;
      let cheaper = b;

      if ((b.price || Infinity) > (a.price || Infinity)) {
        expensive = b;
        cheaper = a;
      }

      if (!expensive.price || !cheaper.price) continue;
      if (cheaper.price >= expensive.price) continue;

      pairs.push({
        similarity,
        expensive_brand: expensive.brand,
        expensive_name: expensive.product_name,
        expensive_price: expensive.price,
        expensive_color: expensive.color,
        expensive_url: expensive.product_url,
        cheaper_brand: cheaper.brand,
        cheaper_name: cheaper.product_name,
        cheaper_price: cheaper.price,
        cheaper_color: cheaper.color,
        cheaper_url: cheaper.product_url,
        savings: Number((expensive.price - cheaper.price).toFixed(2)),
        category: expensive.category
      });
    }
  }

  pairs.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return b.savings - a.savings;
  });

  console.log("\nBetter duplicate candidates:\n");
  console.table(
    pairs.slice(0, 10).map(item => ({
      similarity: Number(item.similarity.toFixed(4)),
      expensive_brand: item.expensive_brand,
      expensive_name: item.expensive_name,
      expensive_price: item.expensive_price,
      cheaper_brand: item.cheaper_brand,
      cheaper_name: item.cheaper_name,
      cheaper_price: item.cheaper_price,
      savings: item.savings,
      category: item.category
    }))
  );

  db.close();
}

main().catch((err) => {
  console.error("Duplicate finder failed:");
  console.error(err);
  try {
    db.close();
  } catch {}
  process.exit(1);
});