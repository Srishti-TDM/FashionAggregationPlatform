const Database = require("better-sqlite3");
const OpenAI = require("openai");

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY.");
  process.exit(1);
}

const db = new Database("zara-products.db");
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

function safeParseSizes(sizesJson) {
  try {
    const parsed = JSON.parse(sizesJson || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function extractQueryFilters(query) {
  const q = query.toLowerCase();

  const colors = [
    "black", "white", "red", "blue", "green", "yellow", "pink",
    "beige", "brown", "gray", "grey", "burgundy", "navy", "cream",
    "ivory", "gold", "silver", "orange", "purple", "ecru"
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

  return { color, category };
}

function normalizeText(value) {
  return (value || "").toLowerCase().trim();
}

function splitColorTokens(colorValue) {
  const cleaned = normalizeText(colorValue)
    .split("|")[0]
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return [];

  return cleaned
    .split("/")
    .map(part => part.trim())
    .filter(Boolean);
}

function analyzeColorMatch(productColor, requestedColor) {
  const colorText = normalizeText(productColor);
  const requested = normalizeText(requestedColor);

  if (!requested) {
    return {
      matches: false,
      exactSolid: false,
      firstColorMatch: false,
      includedSomewhere: false,
      tokenCount: 0
    };
  }

  const tokens = splitColorTokens(colorText);

  const exactSolid =
    tokens.length === 1 &&
    tokens[0] === requested;

  const firstColorMatch =
    tokens.length >= 1 &&
    tokens[0] === requested;

  const includedSomewhere =
    tokens.includes(requested);

  return {
    matches: includedSomewhere,
    exactSolid,
    firstColorMatch,
    includedSomewhere,
    tokenCount: tokens.length
  };
}

function computeBoost(row, filters, query) {
  let boost = 0;

  const queryLower = query.toLowerCase();
  const name = normalizeText(row.product_name);
  const category = normalizeText(row.category);
  const searchText = normalizeText(row.search_text);

  if (filters.category && category === filters.category) {
    boost += 0.12;
  }

  if (filters.color) {
    const colorMatch = analyzeColorMatch(row.color, filters.color);

    if (colorMatch.exactSolid) {
      boost += 0.28; // solid black
    } else if (colorMatch.firstColorMatch && colorMatch.tokenCount > 1) {
      boost += 0.18; // black / white
    } else if (colorMatch.includedSomewhere) {
      boost += 0.08; // ecru / black
    } else if (row.color == null) {
      boost -= 0.03;
    } else {
      boost -= 0.15;
    }

    // Penalize mixed-color items when user likely wants a dominant single-color piece
    if (
      colorMatch.includedSomewhere &&
      !colorMatch.exactSolid &&
      colorMatch.tokenCount > 1
    ) {
      boost -= 0.06 * (colorMatch.tokenCount - 1);
    }
  }

  const importantWords = queryLower
    .split(/\s+/)
    .map(w => w.trim())
    .filter(Boolean)
    .filter(w => !["for", "a", "an", "the", "with", "and"].includes(w));

  for (const word of importantWords) {
    if (name.includes(word)) boost += 0.03;
    if (searchText.includes(word)) boost += 0.015;
  }

  // Extra dress-style heuristics
  if (queryLower.includes("summer")) {
    if (name.includes("linen")) boost += 0.03;
    if (name.includes("strappy")) boost += 0.02;
    if (name.includes("halter")) boost += 0.02;
    if (name.includes("mini")) boost += 0.01;
    if (name.includes("midi")) boost += 0.01;
  }

  if (queryLower.includes("dinner")) {
    if (name.includes("satin")) boost += 0.02;
    if (name.includes("lace")) boost += 0.02;
    if (name.includes("sequin")) boost += 0.01;
  }

  return boost;
}

async function main() {
  const query = process.argv.slice(2).join(" ").trim();

  if (!query) {
    console.log('Usage: node semantic-search.js "black dress for summer dinner"');
    process.exit(1);
  }

  const filters = extractQueryFilters(query);

  const queryResponse = await client.embeddings.create({
    model: "text-embedding-3-small",
    input: query,
  });

  const queryEmbedding = Array.from(queryResponse.data[0].embedding);

  const rows = db.prepare(`
    SELECT
      p.id,
      p.product_name,
      p.price,
      p.price_text,
      p.category,
      p.color,
      p.product_url,
      p.image_url,
      p.sizes_json,
      e.embedding_json,
      e.search_text
    FROM product_embeddings e
    JOIN products p
      ON p.id = e.product_db_id
  `).all();

  let candidates = rows;

  if (filters.category) {
    const categoryMatches = candidates.filter(
      row => normalizeText(row.category) === filters.category
    );
    if (categoryMatches.length >= 5) {
      candidates = categoryMatches;
    }
  }

  if (filters.color) {
    const colorMatches = candidates.filter(row => {
      const match = analyzeColorMatch(row.color, filters.color);
      return match.includedSomewhere;
    });

    if (colorMatches.length >= 5) {
      candidates = colorMatches;
    }
  }

  const scored = candidates.map((row) => {
    const embedding = JSON.parse(row.embedding_json);
    const semanticScore = cosineSimilarity(queryEmbedding, embedding);
    const boost = computeBoost(row, filters, query);
    const finalScore = semanticScore + boost;
    const colorAnalysis = analyzeColorMatch(row.color, filters.color);

    return {
      semanticScore,
      boost,
      score: finalScore,
      product_name: row.product_name,
      price: row.price,
      price_text: row.price_text,
      category: row.category,
      color: row.color,
      product_url: row.product_url,
      image_url: row.image_url,
      sizes: safeParseSizes(row.sizes_json),
      search_text: row.search_text,
      color_rank: colorAnalysis.exactSolid
        ? 3
        : colorAnalysis.firstColorMatch
          ? 2
          : colorAnalysis.includedSomewhere
            ? 1
            : 0
    };
  });

  scored.sort((a, b) => {
    if (b.color_rank !== a.color_rank) return b.color_rank - a.color_rank;
    return b.score - a.score;
  });

  const top = scored.slice(0, 10).map((item) => ({
    score: Number(item.score.toFixed(4)),
    semantic: Number(item.semanticScore.toFixed(4)),
    boost: Number(item.boost.toFixed(4)),
    color_rank: item.color_rank,
    product_name: item.product_name,
    price: item.price,
    category: item.category,
    color: item.color,
    sizes: item.sizes.join(", "),
    product_url: item.product_url,
  }));

  console.log("\nQuery filters:", filters);
  console.table(top);

  db.close();
}

main().catch((err) => {
  console.error("Semantic search failed:");
  console.error(err);
  try {
    db.close();
  } catch {}
  process.exit(1);
});