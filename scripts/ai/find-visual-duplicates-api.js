const path = require("path");
const Database = require("better-sqlite3");
const OpenAI = require("openai");

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY.");
  process.exit(1);
}

console.log("RUNNING API VISUAL duplicate finder");

const db = new Database(path.join(__dirname, "../../data/products.db"));
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const STOPWORDS = new Set([
  "dress", "dresses", "long", "short", "midi", "mini", "maxi",
  "women", "woman", "collection", "zw", "effect", "with", "and",
  "the", "a", "an", "of", "for", "shirtdress"
]);

const STRONG_TOKENS = new Set([
  "halter", "lace", "satin", "ruffled", "ruffle", "asymmetrical",
  "asymmetric", "polka", "dot", "striped", "stripe", "embroidered",
  "sequin", "crochet", "denim", "linen", "pleated", "poplin",
  "cut", "out", "open", "back", "balloon", "flared", "volume",
  "sweetheart", "bandeau", "beaded", "fringed", "jacquard", "plaid",
  "floral", "knit", "ruched", "smocked", "tunic", "slip"
]);

function normalizeText(value) {
  return (value || "").toLowerCase().trim();
}

function tokenize(text) {
  return normalizeText(text)
    .replace(/[^a-z0-9\s/-]/g, " ")
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean);
}

function meaningfulTokens(text) {
  return tokenize(text).filter(t => !STOPWORDS.has(t));
}

function jaccard(tokensA, tokensB) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);

  if (setA.size === 0 && setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }

  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

function sharedTokens(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  return [...setA].filter(x => setB.has(x));
}

function normalizeColor(color) {
  if (!color) return [];
  return normalizeText(color)
    .split("|")[0]
    .split("/")
    .map(x => x.trim())
    .filter(Boolean);
}

function colorOverlapScore(a, b) {
  const aColors = normalizeColor(a.color);
  const bColors = normalizeColor(b.color);

  if (!aColors.length || !bColors.length) return 0;
  return jaccard(aColors, bColors);
}

function isUsableImage(url) {
  if (!url) return false;
  const lower = url.toLowerCase();
  if (lower.startsWith("data:image/")) return false;
  return lower.startsWith("http");
}

function normalizeImageUrl(url) {
  if (!isUsableImage(url)) return null;

  if (url.includes("image.hm.com")) {
    return url.replace(/imwidth=\d+/gi, "imwidth=768");
  }

  return url;
}

function silhouetteMismatch(a, b) {
  const textA = normalizeText(a.product_name);
  const textB = normalizeText(b.product_name);

  const types = ["mini", "midi", "maxi", "short", "long"];
  for (const t of types) {
    const aHas = textA.includes(t);
    const bHas = textB.includes(t);
    if (aHas !== bHas) return true;
  }

  return false;
}

function textSimilarity(a, b) {
  if (a.brand === b.brand) return -1;
  if ((a.category || "").toLowerCase() !== (b.category || "").toLowerCase()) return -1;
  if (silhouetteMismatch(a, b)) return -1;

  const tokensA = meaningfulTokens(a.product_name);
  const tokensB = meaningfulTokens(b.product_name);

  const overlap = sharedTokens(tokensA, tokensB);
  const strongOverlap = overlap.filter(t => STRONG_TOKENS.has(t));

  if (strongOverlap.length === 0) return -1;
  if (overlap.length < 2) return -1;

  const base = jaccard(tokensA, tokensB);
  const colorScore = colorOverlapScore(a, b);

  let score = base;
  score += strongOverlap.length * 0.15;
  score += colorScore * 0.08;

  return score;
}

async function judgeVisualSimilarity(a, b) {
  const imageA = normalizeImageUrl(a.image_url);
  const imageB = normalizeImageUrl(b.image_url);

  if (!imageA || !imageB) {
    return {
      keep: false,
      similarity_score: 0,
      same_garment_type: false,
      same_silhouette: false,
      same_key_details: false,
      reason: "Missing usable image URL."
    };
  }

  const response = await client.chat.completions.create({
    model: "gpt-4.1-mini",
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: [
          {
            type: "text",
            text:
              "You compare two fashion product images. " +
              "Be strict. Return JSON only with keys: " +
              "similarity_score, same_garment_type, same_silhouette, same_key_details, keep, reason. " +
              "similarity_score must be a number from 0 to 1. " +
              "keep should be true only if the two items would reasonably be shown to a shopper as visual alternatives."
          }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `Product A: ${a.brand} | ${a.product_name} | ${a.color || "unknown color"} | ${a.category}\n` +
              `Product B: ${b.brand} | ${b.product_name} | ${b.color || "unknown color"} | ${b.category}\n\n` +
              "Judge visual similarity based mainly on silhouette, neckline, sleeve structure, hem/length impression, print/pattern, and overall look."
          },
          {
            type: "image_url",
            image_url: { url: imageA }
          },
          {
            type: "image_url",
            image_url: { url: imageB }
          }
        ]
      }
    ]
  });

  const content = response.choices?.[0]?.message?.content || "{}";

  try {
    const parsed = JSON.parse(content);
    return {
      keep: Boolean(parsed.keep),
      similarity_score: Number(parsed.similarity_score) || 0,
      same_garment_type: Boolean(parsed.same_garment_type),
      same_silhouette: Boolean(parsed.same_silhouette),
      same_key_details: Boolean(parsed.same_key_details),
      reason: parsed.reason || ""
    };
  } catch {
    return {
      keep: false,
      similarity_score: 0,
      same_garment_type: false,
      same_silhouette: false,
      same_key_details: false,
      reason: "Model returned invalid JSON."
    };
  }
}

async function main() {
  const rows = db.prepare(`
    SELECT id, brand, product_name, price, color, category, product_url, image_url
    FROM products
    WHERE product_name IS NOT NULL
      AND price IS NOT NULL
      AND brand IS NOT NULL
      AND category IS NOT NULL
  `).all();

  console.log(`Loaded ${rows.length} products`);

  const textCandidates = [];

  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];

      if (a.brand === b.brand) continue;
      if (!isUsableImage(a.image_url) || !isUsableImage(b.image_url)) continue;

      const sim = textSimilarity(a, b);
      if (sim < 1.0) continue;

      let expensive = a;
      let cheaper = b;

      if ((b.price || Infinity) > (a.price || Infinity)) {
        expensive = b;
        cheaper = a;
      }

      if (!expensive.price || !cheaper.price) continue;
      if (cheaper.price >= expensive.price) continue;

      textCandidates.push({
        text_similarity: Number(sim.toFixed(4)),
        expensive,
        cheaper,
        savings: Number((expensive.price - cheaper.price).toFixed(2))
      });
    }
  }

  textCandidates.sort((a, b) => {
    if (b.text_similarity !== a.text_similarity) {
      return b.text_similarity - a.text_similarity;
    }
    return b.savings - a.savings;
  });

  const shortlist = textCandidates.slice(0, 10);
  console.log(`Text shortlist: ${shortlist.length}`);

  const finalMatches = [];

  for (const candidate of shortlist) {
    const verdict = await judgeVisualSimilarity(candidate.expensive, candidate.cheaper);

    if (!verdict.keep) continue;
    if (verdict.similarity_score < 0.75) continue;

    finalMatches.push({
      text_similarity: candidate.text_similarity,
      visual_similarity: Number(verdict.similarity_score.toFixed(3)),
      expensive_brand: candidate.expensive.brand,
      expensive_name: candidate.expensive.product_name,
      expensive_price: candidate.expensive.price,
      expensive_url: candidate.expensive.product_url,
      cheaper_brand: candidate.cheaper.brand,
      cheaper_name: candidate.cheaper.product_name,
      cheaper_price: candidate.cheaper.price,
      cheaper_url: candidate.cheaper.product_url,
      savings: candidate.savings,
      category: candidate.expensive.category,
      reason: verdict.reason
    });

    console.log(
      `KEEP: ${candidate.expensive.product_name}  <->  ${candidate.cheaper.product_name} | ` +
      `visual=${verdict.similarity_score}`
    );
  }

  finalMatches.sort((a, b) => {
    if (b.visual_similarity !== a.visual_similarity) {
      return b.visual_similarity - a.visual_similarity;
    }
    return b.savings - a.savings;
  });

  console.log("\nAPI VISUAL DUPLICATES:\n");
  console.table(finalMatches.slice(0, 20));

  db.close();
}

main().catch((err) => {
  console.error("API visual duplicate finder failed:");
  console.error(err);
  try {
    db.close();
  } catch {}
  process.exit(1);
});