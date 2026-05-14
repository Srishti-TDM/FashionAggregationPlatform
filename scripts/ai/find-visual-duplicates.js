const path = require("path");
const Database = require("better-sqlite3");

console.log("RUNNING STRICT LOCAL duplicate finder (NO API)");

const db = new Database(path.join(__dirname, "../../data/products.db"));

const STOPWORDS = new Set([
  "dress", "dresses", "long", "short", "midi", "mini", "maxi",
  "women", "woman", "collection", "zw", "effect", "with", "and",
  "the", "a", "an", "of", "for", "collection", "shirtdress"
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

function similarity(a, b) {
  if (a.brand === b.brand) return -1;
  if ((a.category || "").toLowerCase() !== (b.category || "").toLowerCase()) return -1;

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

function main() {
  const rows = db.prepare(`
    SELECT id, brand, product_name, price, color, category, product_url, image_url
    FROM products
    WHERE product_name IS NOT NULL
      AND price IS NOT NULL
      AND brand IS NOT NULL
      AND category IS NOT NULL
  `).all();

  console.log(`Loaded ${rows.length} products`);

  const pairs = [];

  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];

      if (a.brand === b.brand) continue;
      if (!isUsableImage(a.image_url) || !isUsableImage(b.image_url)) continue;

      const sim = similarity(a, b);
      if (sim < 0.9) continue;

      let expensive = a;
      let cheaper = b;

      if ((b.price || Infinity) > (a.price || Infinity)) {
        expensive = b;
        cheaper = a;
      }

      if (!expensive.price || !cheaper.price) continue;
      if (cheaper.price >= expensive.price) continue;

      pairs.push({
        similarity: Number(sim.toFixed(4)),
        expensive_brand: expensive.brand,
        expensive_name: expensive.product_name,
        expensive_price: expensive.price,
        expensive_url: expensive.product_url,
        cheaper_brand: cheaper.brand,
        cheaper_name: cheaper.product_name,
        cheaper_price: cheaper.price,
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

  console.log("\nSTRICT DUPLICATES:\n");
  console.table(pairs.slice(0, 20));

  db.close();
}

main();