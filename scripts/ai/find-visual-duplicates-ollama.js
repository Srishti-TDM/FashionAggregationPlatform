const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");

console.log("RUNNING OLLAMA ATTRIBUTE-BASED VISUAL duplicate finder");

const db = new Database(path.join(__dirname, "../../data/products.db"));

const OLLAMA_URL = "http://localhost:11434/api/generate";
const OLLAMA_MODEL = "gemma3:4b";
const CACHE_FILE = path.join(__dirname, "../../data/ollama-attribute-cache.json");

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
  "floral", "knit", "ruched", "smocked", "tunic", "slip", "cowl",
  "draped"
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

function loadCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveCache(cache) {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), "utf8");
}

function pairCacheKey(a, b) {
  const left = `${a.brand}|${a.product_url}`;
  const right = `${b.brand}|${b.product_url}`;
  return [left, right].sort().join(" <-> ");
}

async function imageUrlToBase64(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch image: ${url} (${response.status})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer).toString("base64");
}

function cleanAttr(value, fallback = "unknown") {
  if (value == null) return fallback;
  const v = String(value).trim().toLowerCase();
  return v || fallback;
}

function cleanDetails(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(x => cleanAttr(x, ""))
    .filter(Boolean)
    .slice(0, 10);
}

function normalizeAttributes(obj = {}) {
  return {
    garment_type: cleanAttr(obj.garment_type),
    length_bucket: cleanAttr(obj.length_bucket),
    neckline: cleanAttr(obj.neckline),
    sleeve_type: cleanAttr(obj.sleeve_type),
    silhouette: cleanAttr(obj.silhouette),
    pattern_type: cleanAttr(obj.pattern_type),
    fabric_appearance: cleanAttr(obj.fabric_appearance),
    color_family: cleanAttr(obj.color_family),
    key_details: cleanDetails(obj.key_details)
  };
}

async function extractPairAttributesOllama(a, b, cache) {
  const key = pairCacheKey(a, b);
  if (cache[key]) return cache[key];

  const imageAUrl = normalizeImageUrl(a.image_url);
  const imageBUrl = normalizeImageUrl(b.image_url);

  if (!imageAUrl || !imageBUrl) {
    const result = {
      product_a: normalizeAttributes(),
      product_b: normalizeAttributes(),
      raw_reason: "Missing usable image URL."
    };
    cache[key] = result;
    return result;
  }

  const [imageABase64, imageBBase64] = await Promise.all([
    imageUrlToBase64(imageAUrl),
    imageUrlToBase64(imageBUrl)
  ]);

  const prompt = `
You are analyzing two fashion product images.

Return JSON only.

For each product, extract ONLY visible attributes. Be conservative.
If something is unclear, use "unknown".

Allowed values:
- garment_type: dress, jumpsuit, pants, skirt, top, unknown
- length_bucket: mini, midi, maxi, unknown
- neckline: cowl, halter, v-neck, scoop, square, strapless, asymmetrical, crew, sweetheart, unknown
- sleeve_type: sleeveless, spaghetti straps, straps, cap sleeve, short sleeve, draped sleeve, long sleeve, one-shoulder, unknown
- silhouette: bodycon, column, slip, fit-and-flare, a-line, flowy, straight, unknown
- pattern_type: solid, polka dot, floral, striped, lace pattern, unknown
- fabric_appearance: satin, knit, linen, chiffon, lace, cotton, unknown
- color_family: black, white, beige, brown, blue, green, red, burgundy, pink, yellow, purple, orange, gray, unknown
- key_details: short array of visible details

Output format:
{
  "product_a": {
    "garment_type": "...",
    "length_bucket": "...",
    "neckline": "...",
    "sleeve_type": "...",
    "silhouette": "...",
    "pattern_type": "...",
    "fabric_appearance": "...",
    "color_family": "...",
    "key_details": ["...", "..."]
  },
  "product_b": {
    "garment_type": "...",
    "length_bucket": "...",
    "neckline": "...",
    "sleeve_type": "...",
    "silhouette": "...",
    "pattern_type": "...",
    "fabric_appearance": "...",
    "color_family": "...",
    "key_details": ["...", "..."]
  }
}

Product A metadata:
Brand: ${a.brand}
Name: ${a.product_name}
Category: ${a.category}
Color text: ${a.color || "unknown"}

Product B metadata:
Brand: ${b.brand}
Name: ${b.product_name}
Category: ${b.category}
Color text: ${b.color || "unknown"}
`.trim();

  const response = await fetch(OLLAMA_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      prompt,
      images: [imageABase64, imageBBase64],
      stream: false,
      format: "json"
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Ollama request failed: ${response.status} ${text}`);
  }

  const data = await response.json();

  let parsed;
  try {
    parsed = JSON.parse(data.response);
  } catch {
    parsed = {};
  }

  const result = {
    product_a: normalizeAttributes(parsed.product_a),
    product_b: normalizeAttributes(parsed.product_b),
    raw_reason: parsed.reason || ""
  };

  cache[key] = result;
  return result;
}

function detailsOverlap(aDetails, bDetails) {
  return jaccard(aDetails || [], bDetails || []);
}

function attributeCompare(attrsA, attrsB) {
  const reasons = [];
  let score = 0;
  let hardReject = false;
  let softMismatchCount = 0;

  function exact(field, weight, label, required = false) {
    const a = attrsA[field];
    const b = attrsB[field];

    if (a === "unknown" || b === "unknown") return;

    if (a === b) {
      score += weight;
      reasons.push(`${label} matches`);
    } else {
      if (required) hardReject = true;
      softMismatchCount += 1;
      reasons.push(`${label} mismatch: ${a} vs ${b}`);
    }
  }

  exact("garment_type", 0.15, "garment type", true);
  exact("length_bucket", 0.18, "length", true);
  exact("pattern_type", 0.14, "pattern", true);
  exact("silhouette", 0.18, "silhouette", true);
  exact("neckline", 0.13, "neckline", false);
  exact("sleeve_type", 0.13, "sleeve type", false);
  exact("fabric_appearance", 0.12, "fabric appearance", false);
  exact("color_family", 0.10, "color family", false);

  const detailScore = detailsOverlap(attrsA.key_details, attrsB.key_details);
  if (detailScore > 0) {
    score += detailScore * 0.12;
    reasons.push(`detail overlap ${detailScore.toFixed(2)}`);
  }

  if (hardReject) {
    return {
      keep: false,
      visual_score: Number(score.toFixed(3)),
      reasons
    };
  }

  if (softMismatchCount >= 3) {
    return {
      keep: false,
      visual_score: Number(score.toFixed(3)),
      reasons
    };
  }

  const keep = score >= 0.58;

  return {
    keep,
    visual_score: Number(score.toFixed(3)),
    reasons
  };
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

  const cache = loadCache();
  const finalMatches = [];

  for (const candidate of shortlist) {
    try {
      const extracted = await extractPairAttributesOllama(
        candidate.expensive,
        candidate.cheaper,
        cache
      );
      saveCache(cache);

      const comparison = attributeCompare(
        extracted.product_a,
        extracted.product_b
      );

      if (!comparison.keep) {
        console.log(
          `REJECT: ${candidate.expensive.product_name} <-> ${candidate.cheaper.product_name} | ` +
          `visual=${comparison.visual_score} | ${comparison.reasons.join("; ")}`
        );
        continue;
      }

      finalMatches.push({
        text_similarity: candidate.text_similarity,
        visual_similarity: comparison.visual_score,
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
        extracted_a: extracted.product_a,
        extracted_b: extracted.product_b,
        reason: comparison.reasons.join("; ")
      });

      console.log(
        `KEEP: ${candidate.expensive.product_name} <-> ${candidate.cheaper.product_name} | visual=${comparison.visual_score}`
      );
    } catch (err) {
      console.error(
        `Failed on pair: ${candidate.expensive.product_name} <-> ${candidate.cheaper.product_name}`
      );
      console.error(err.message);
    }
  }

  finalMatches.sort((a, b) => {
    if (b.visual_similarity !== a.visual_similarity) {
      return b.visual_similarity - a.visual_similarity;
    }
    return b.savings - a.savings;
  });

  console.log("\nOLLAMA ATTRIBUTE-BASED VISUAL DUPLICATES:\n");
  console.table(
    finalMatches.slice(0, 20).map(item => ({
      text_similarity: item.text_similarity,
      visual_similarity: item.visual_similarity,
      expensive_brand: item.expensive_brand,
      expensive_name: item.expensive_name,
      cheaper_brand: item.cheaper_brand,
      cheaper_name: item.cheaper_name,
      savings: item.savings,
      reason: item.reason
    }))
  );

  db.close();
}

main().catch((err) => {
  console.error("Ollama attribute-based duplicate finder failed:");
  console.error(err);
  try {
    db.close();
  } catch {}
  process.exit(1);
});