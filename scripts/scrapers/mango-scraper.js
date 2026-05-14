const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const CATEGORY_URLS = [
  "https://shop.mango.com/us/en/c/women/dresses-and-jumpsuits/e6bb8705"
];
const OUTPUT_FILE = path.join(__dirname, "../../data/mango-products.json");
const DEBUG_DIR = path.join(__dirname, "../debug");

function normalizePrice(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/[^0-9.,]/g, "").replace(/,/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function absoluteUrl(href) {
  if (!href) return null;
  if (href.startsWith("http")) return href;
  return `https://shop.mango.com${href}`;
}

function normalizeProductUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

function slugToCategory(url) {
  const lower = url.toLowerCase();
  if (lower.includes("dress")) return "dresses";
  if (lower.includes("jumpsuit")) return "jumpsuits";
  if (lower.includes("top")) return "tops";
  if (lower.includes("trouser") || lower.includes("pant")) return "pants";
  return "unknown";
}

function loadExistingProducts() {
  try {
    if (!fs.existsSync(OUTPUT_FILE)) return [];
    const raw = fs.readFileSync(OUTPUT_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.log(`Could not load existing JSON file: ${err.message}`);
    return [];
  }
}

function saveProducts(products) {
  fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(products, null, 2), "utf8");
}

function isGoodMangoImage(url) {
  if (!url) return false;
  const lower = String(url).toLowerCase();

  return (
    lower.startsWith("http") &&
    lower.includes("media.mango.com") &&
    lower.includes("/is/image/")
  );
}

async function acceptCookies(page) {
  const selectors = [
    'button:has-text("Accept")',
    'button:has-text("Accept all")',
    'button:has-text("Allow all")',
    '#onetrust-accept-btn-handler'
  ];

  for (const selector of selectors) {
    try {
      const btn = page.locator(selector).first();
      await btn.waitFor({ state: "visible", timeout: 2500 });
      await btn.click();
      console.log(`Clicked cookie button: ${selector}`);
      return;
    } catch {}
  }

  console.log("No cookie popup matched.");
}

async function scrollUntilStable(page, maxRounds = 20) {
  let previousHeight = 0;

  for (let i = 0; i < maxRounds; i++) {
    const currentHeight = await page.evaluate(() => document.body.scrollHeight);
    console.log(`Scroll round ${i + 1}: ${currentHeight}`);

    if (currentHeight === previousHeight) break;
    previousHeight = currentHeight;

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(2200);
  }
}

async function debugCategoryPage(page, label) {
  const info = await page.evaluate(() => {
    const imgsWithRef = Array.from(document.querySelectorAll("img"))
      .filter(img => /Ref:/i.test(img.alt || ""))
      .slice(0, 8)
      .map(img => ({
        alt: img.alt,
        src: img.currentSrc || img.src,
        href: img.closest("a")?.href || null
      }));

    return {
      title: document.title,
      url: window.location.href,
      anchorCount: document.querySelectorAll("a").length,
      articleCount: document.querySelectorAll("article").length,
      imgCount: document.querySelectorAll("img").length,
      scriptLdJsonCount: document.querySelectorAll('script[type="application/ld+json"]').length,
      imgsWithRefSample: imgsWithRef,
      bodyTextSample: document.body.innerText.slice(0, 2000)
    };
  });

  console.log(`\n=== DEBUG FOR ${label} ===`);
  console.log(info);

  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(DEBUG_DIR, `debug-mango-${label}.html`),
      await page.content(),
      "utf8"
    );
  } catch (err) {
    console.log(`Could not save debug HTML for ${label}: ${err.message}`);
  }
}

async function extractProductCards(page, fallbackCategory) {
  return await page.evaluate((fallbackCategory) => {
    function cleanText(value) {
      return (value || "").replace(/\s+/g, " ").trim();
    }

    function extractColorFromAlt(alt) {
      const parts = String(alt).split(" - ");
      if (parts.length < 2) return null;

      const maybeDetails = parts[1];
      const colorMatch = maybeDetails.match(/,\s*([^,.]+)\.\s*Ref:/i);
      if (colorMatch) return cleanText(colorMatch[1]);

      return null;
    }

    function extractRefFromAlt(alt) {
      const match = String(alt).match(/Ref:\s*([0-9-]+)/i);
      return match ? match[1] : null;
    }

    const rawResults = [];
    const images = Array.from(document.querySelectorAll("img"));

    for (const img of images) {
      const alt = cleanText(img.alt);
      const src = img.currentSrc || img.src || "";

      if (!/Ref:/i.test(alt)) continue;
      if (!/General plane/i.test(alt)) continue;

      const ref = extractRefFromAlt(alt);
      if (!ref) continue;

      const title = cleanText(alt.split(" - ")[0]);
      if (!title) continue;

      const anchor = img.closest("a");
      const href = anchor?.href || anchor?.getAttribute("href") || null;
      const color = extractColorFromAlt(alt);

      rawResults.push({
        ref,
        href,
        title,
        priceText: null,
        image: src || null,
        color: color || null,
        sizes: [],
        category: fallbackCategory,
        source: "img_alt_general_plane"
      });
    }

    const byRef = new Map();
    for (const item of rawResults) {
      if (!byRef.has(item.ref)) {
        byRef.set(item.ref, item);
      }
    }

    const results = Array.from(byRef.values());

    const lines = document.body.innerText
      .split("\n")
      .map(line => line.trim())
      .filter(Boolean);

    const validSizeTokens = new Set([
      "XXS", "XS", "S", "M", "L", "XL", "XXL",
      "1XL", "2XL", "3XL", "4XL",
      "0", "2", "4", "6", "8", "10", "12", "14", "16", "18", "20"
    ]);

    for (const product of results) {
      const idx = lines.findIndex(line => line === product.title);
      if (idx === -1) continue;

      const nearby = lines.slice(idx, idx + 18);

      const priceLine = nearby.find(line => /US\$\s?\d+(?:\.\d{2})?/i.test(line));
      if (priceLine) {
        const match = priceLine.match(/US\$\s?\d+(?:\.\d{2})?/i);
        product.priceText = match ? match[0] : null;
      }

      const sizes = [];
      let sawSizesLabel = false;

      for (const line of nearby) {
        if (/^sizes?$/i.test(line)) {
          sawSizesLabel = true;
          continue;
        }

        if (!sawSizesLabel) continue;

        if (/^colors?$/i.test(line)) break;
        if (/^current price/i.test(line)) continue;
        if (/^new now/i.test(line)) continue;
        if (/^plus available$/i.test(line)) continue;
        if (/^online exclusive$/i.test(line)) continue;
        if (/^new now -/i.test(line)) continue;
        if (/US\$\s?\d+(?:\.\d{2})?/i.test(line)) continue;

        const normalized = line.toUpperCase();
        if (validSizeTokens.has(normalized)) {
          sizes.push(normalized);
        } else if (sizes.length > 0) {
          break;
        }
      }

      product.sizes = [...new Set(sizes)];
    }

    const filtered = results.filter(item => item.title && item.priceText);

    console.log("Mango DOM extraction debug:", {
      totalFoundFromImages: rawResults.length,
      totalUniqueRefs: results.length,
      totalAfterPriceAttach: filtered.length,
      first: filtered[0] || null
    });

    return filtered;
  }, fallbackCategory);
}

async function main() {
  const existingProducts = loadExistingProducts();
  const allProducts = [...existingProducts];

  const seenUrls = new Set(
    existingProducts
      .map(item =>
        item.normalized_product_url ||
        item.product_url ||
        `${item.brand}||${item.product_name}||${item.price_text}`
      )
      .filter(Boolean)
  );

  let nextId =
    existingProducts.reduce((max, item) => {
      const id = Number(item.product_id);
      return Number.isFinite(id) ? Math.max(max, id) : max;
    }, 0) + 1;

  console.log(`Loaded ${existingProducts.length} existing products from JSON.`);

  const browser = await chromium.launch({
    headless: false,
    slowMo: 100
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
  });

  const page = await context.newPage();

  try {
    for (let i = 0; i < CATEGORY_URLS.length; i++) {
      const categoryUrl = CATEGORY_URLS[i];
      const label = `category-${i + 1}`;

      console.log(`\nScraping category: ${categoryUrl}`);
      await page.goto(categoryUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });

      await page.waitForTimeout(5000);
      await acceptCookies(page);
      await page.waitForTimeout(2000);
      await scrollUntilStable(page);
      await debugCategoryPage(page, label);

      const fallbackCategory = slugToCategory(categoryUrl);
      const cards = await extractProductCards(page, fallbackCategory);

      console.log(`Found ${cards.length} product cards on ${categoryUrl}`);

      for (const card of cards) {
        const productUrl = card.href ? absoluteUrl(card.href) : null;
        const normalizedProductUrl = productUrl
          ? normalizeProductUrl(productUrl)
          : null;

        const dedupeKey =
          normalizedProductUrl ||
          `Mango||${card.title}||${card.priceText}`;

        if (seenUrls.has(dedupeKey)) continue;
        seenUrls.add(dedupeKey);

        const imageUrl = isGoodMangoImage(card.image) ? card.image : null;

        const item = {
          product_id: String(nextId++),
          brand: "Mango",
          product_name: card.title || null,
          price: normalizePrice(card.priceText),
          price_text: card.priceText || null,
          image_url: imageUrl,
          product_url: productUrl,
          normalized_product_url: normalizedProductUrl,
          category: fallbackCategory,
          color: card.color || null,
          sizes: Array.isArray(card.sizes) ? card.sizes : [],
          description: null,
          scraped_at: new Date().toISOString()
        };

        if (item.product_name && item.price_text) {
          allProducts.push(item);
          saveProducts(allProducts);
          console.log(
            `Saved: ${item.product_name} | color: ${item.color} | image: ${item.image_url} | url: ${item.product_url}`
          );
        }
      }
    }

    console.log(`\nDone. Saved ${allProducts.length} total products to mango-products.json`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});