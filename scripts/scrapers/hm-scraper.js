const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const CATEGORY_URLS = [
  "https://www2.hm.com/en_us/women/products/dresses.html",
  "https://www2.hm.com/en_us/women/products/tops.html",
  "https://www2.hm.com/en_us/women/products/pants.html"
];

const OUTPUT_FILE = path.join(__dirname, "../../data/hm-products.json");

function normalizePrice(text) {
  if (!text) return null;
  const cleaned = text.replace(/[^0-9.,]/g, "").replace(/,/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function absoluteUrl(href) {
  if (!href) return null;
  if (href.startsWith("http")) return href;
  return `https://www2.hm.com${href}`;
}
function normalizeImageUrl(url) {
  if (!url) return null;
  if (url.startsWith("data:image/")) return null;

  if (url.includes("image.hm.com")) {
    return url.replace(/imwidth=\d+/i, "imwidth=768");
  }

  return url;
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
  if (lower.includes("top")) return "tops";
  if (lower.includes("pant")) return "pants";
  if (lower.includes("skirt")) return "skirts";
  if (lower.includes("jacket")) return "jackets";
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
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(products, null, 2), "utf8");
}

async function acceptCookies(page) {
  const selectors = [
    'button:has-text("Accept all cookies")',
    'button:has-text("Accept all")',
    'button:has-text("Accept")',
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
    return {
      title: document.title,
      url: window.location.href,
      anchorCount: document.querySelectorAll("a").length,
      articleCount: document.querySelectorAll("article").length,
      imgCount: document.querySelectorAll("img").length,
      bodyTextSample: document.body.innerText.slice(0, 1200)
    };
  });

  console.log(`\n=== DEBUG FOR ${label} ===`);
  console.log(info);

  try {
    fs.writeFileSync(`debug-hm-${label}.html`, await page.content(), "utf8");
  } catch (err) {
    console.log(`Could not save debug HTML for ${label}: ${err.message}`);
  }
}

async function extractProductCards(page, fallbackCategory) {
  return await page.evaluate((fallbackCategory) => {
    const results = [];
    const seen = new Set();

    function cleanText(value) {
      return (value || "").replace(/\s+/g, " ").trim();
    }

    function looksLikeColorText(value) {
      const v = cleanText(value);
      if (!v) return false;

      const lower = v.toLowerCase();

      const colorWords = [
        "black", "white", "blue", "navy", "red", "green", "khaki", "beige",
        "brown", "grey", "gray", "pink", "cream", "ivory", "yellow", "orange",
        "purple", "turquoise", "denim", "floral", "patterned", "striped",
        "striped", "zebra", "print", "printed", "ecru", "light", "dark"
      ];

      return colorWords.some(word => lower.includes(word));
    }

    function extractTitle(card, anchor, text) {
      const lines = text
        .split("\n")
        .map(x => x.trim())
        .filter(Boolean);

      const filteredLines = lines.filter(line => {
        const lower = line.toLowerCase();
        return (
          !lower.startsWith("save to favorites") &&
          !lower.startsWith("select color") &&
          !lower.startsWith("quick add") &&
          !lower.startsWith("new arrival") &&
          !lower.startsWith("member price") &&
          !lower.startsWith("shop now") &&
          !lower.startsWith("+") &&
          !lower.startsWith("s/s ") &&
          !line.includes("$")
        );
      });

      return (
        cleanText(card?.querySelector("h2,h3")?.textContent) ||
        cleanText(anchor.getAttribute("title")) ||
        filteredLines[0] ||
        null
      );
    }

    function extractColor(card, anchor, title, text) {
      const imgEl = card?.querySelector("img");

      const possibleValues = [
        imgEl?.getAttribute("alt"),
        imgEl?.getAttribute("aria-label"),
        imgEl?.getAttribute("title"),
        imgEl?.getAttribute("data-alt"),
        imgEl?.getAttribute("data-title"),
        anchor.getAttribute("aria-label"),
        anchor.getAttribute("title"),
        card?.getAttribute("data-color"),
        card?.getAttribute("data-articlecolor"),
        card?.getAttribute("data-maincolor"),
        card?.getAttribute("data-defaultcolor"),
        card?.getAttribute("data-color-name")
      ]
        .map(cleanText)
        .filter(Boolean);

      for (const value of possibleValues) {
        if (title && value.toLowerCase().startsWith(title.toLowerCase() + " - ")) {
          const maybeColor = value.slice(title.length + 3).trim();
          if (looksLikeColorText(maybeColor)) return maybeColor;
        }

        const separatorIndex = value.indexOf(" - ");
        if (separatorIndex !== -1) {
          const maybeTitle = value.slice(0, separatorIndex).trim();
          const maybeColor = value.slice(separatorIndex + 3).trim();
          if (
            title &&
            maybeTitle.toLowerCase() === title.toLowerCase() &&
            looksLikeColorText(maybeColor)
          ) {
            return maybeColor;
          }
        }

        if (looksLikeColorText(value) && (!title || value.toLowerCase() !== title.toLowerCase())) {
          return value;
        }
      }

      const swatchCandidates = Array.from(
        card.querySelectorAll(
          '[aria-label], [title], [data-color], [data-color-name], [data-articlecolor], button, li'
        )
      )
        .map(el =>
          cleanText(
            el.getAttribute("data-color") ||
            el.getAttribute("data-color-name") ||
            el.getAttribute("data-articlecolor") ||
            el.getAttribute("title") ||
            el.getAttribute("aria-label") ||
            el.textContent
          )
        )
        .filter(Boolean);

      for (const value of swatchCandidates) {
        const lower = value.toLowerCase();
        if (
          looksLikeColorText(value) &&
          !lower.includes("save to favorites") &&
          !lower.includes("quick add") &&
          !lower.includes("shopping bag")
        ) {
          return value;
        }
      }

      const lines = text
        .split("\n")
        .map(x => x.trim())
        .filter(Boolean);

      const textCandidates = lines.filter(line => {
        const lower = line.toLowerCase();
        return (
          looksLikeColorText(line) &&
          !lower.includes("save to favorites") &&
          !lower.includes("quick add") &&
          !lower.includes("shopping bag") &&
          !lower.includes("pick up today") &&
          !lower.includes("sort by") &&
          !line.includes("$") &&
          (!title || lower !== title.toLowerCase())
        );
      });

      if (textCandidates.length) {
        return textCandidates[0];
      }

      return null;
    }

    const anchors = Array.from(
      document.querySelectorAll('a[href*="/productpage."]')
    );

    for (const [index, a] of anchors.entries()) {
      const href = a.getAttribute("href");
      if (!href || seen.has(href)) continue;

      const card =
        a.closest("article") ||
        a.closest("li") ||
        a.closest('[class*="product-item"]') ||
        a.closest("div");

      const text = card?.innerText || a.innerText || "";
      const imgEl = card?.querySelector("img");

      let image = null;
      const srcset =
        imgEl?.getAttribute("srcset") ||
        imgEl?.getAttribute("data-srcset") ||
        null;

      if (srcset) {
        const firstUrl = srcset.split(",")[0].trim().split(" ")[0].trim();
        if (firstUrl) image = firstUrl;
      }

      if (!image) {
        image =
          imgEl?.getAttribute("data-src") ||
          imgEl?.getAttribute("src") ||
          null;
      }

      const title = extractTitle(card, a, text);
      const color = extractColor(card, a, title, text);

      const priceText =
        text.match(/\$ ?\d+(?:\.\d{2})?/)?.[0] ||
        null;

      if (index === 0) {
        console.log("HM first-card debug:", {
          title,
          color,
          imgAlt: imgEl?.getAttribute("alt") || null,
          imgAria: imgEl?.getAttribute("aria-label") || null,
          imgTitle: imgEl?.getAttribute("title") || null,
          anchorAria: a.getAttribute("aria-label") || null,
          anchorTitle: a.getAttribute("title") || null,
          cardDataColor: card?.getAttribute("data-color") || null,
          cardDataArticleColor: card?.getAttribute("data-articlecolor") || null,
          textSample: text.slice(0, 300)
        });
      }

      results.push({
        href,
        title,
        color,
        priceText,
        image,
        category: fallbackCategory
      });

      seen.add(href);
    }

    return results;
  }, fallbackCategory);
}

async function main() {
  const existingProducts = loadExistingProducts();
  const allProducts = [...existingProducts];

  const seenUrls = new Set(
    existingProducts
      .map(item => item.normalized_product_url || item.product_url)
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
      await page.goto(categoryUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(5000);

      await acceptCookies(page);
      await page.waitForTimeout(2000);
      await scrollUntilStable(page);
      await debugCategoryPage(page, label);

      const fallbackCategory = slugToCategory(categoryUrl);
      const cards = await extractProductCards(page, fallbackCategory);

      console.log(`Found ${cards.length} product cards on ${categoryUrl}`);

      for (const card of cards) {
        const productUrl = absoluteUrl(card.href);
        const normalizedProductUrl = normalizeProductUrl(productUrl);

        if (!productUrl || seenUrls.has(normalizedProductUrl)) continue;
        seenUrls.add(normalizedProductUrl);

        const item = {
          product_id: String(nextId++),
          brand: "H&M",
          product_name: card.title || null,
          price: normalizePrice(card.priceText),
          price_text: card.priceText || null,
          image_url: card.image || null,
          product_url: productUrl,
          normalized_product_url: normalizedProductUrl,
          category: fallbackCategory,
          color: card.color || null,
          sizes: [],
          description: null,
          scraped_at: new Date().toISOString()
        };

        if (
          item.product_name &&
          item.product_name.toLowerCase() !== "access denied" &&
          item.product_url
        ) {
          allProducts.push(item);
          saveProducts(allProducts);
          console.log(`Saved: ${item.product_name} | color: ${item.color}`);
        } else {
          console.log(`Skipped incomplete or blocked item: ${productUrl}`);
        }

        await page.waitForTimeout(250);
      }
    }

    console.log(`\nDone. Saved ${allProducts.length} total products to hm-products.json`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});