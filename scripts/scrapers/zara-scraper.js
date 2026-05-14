const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const CATEGORY_URLS = [
  "https://www.zara.com/us/en/woman-dresses-l1066.html",
  "https://www.zara.com/us/en/woman-tops-l1320.html",
  "https://www.zara.com/us/en/woman-pants-l1335.html"
];

const OUTPUT_FILE = path.join(__dirname, "../../data/zara-products.json");

function normalizePrice(text) {
  if (!text) return null;
  const cleaned = text.replace(/[^0-9.,]/g, "").replace(/,/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function absoluteUrl(href) {
  if (!href) return null;
  if (href.startsWith("http")) return href;
  return `https://www.zara.com${href}`;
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
  if (lower.includes("pant") || lower.includes("trouser")) return "pants";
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

function isGoodZaraImage(url) {
  if (!url) return false;

  const lower = url.toLowerCase();

  if (!lower.includes("static.zara.net")) return false;
  if (lower.endsWith(".svg")) return false;
  if (lower.includes("segundamano-p")) return false;
  if (lower.includes("w=0")) return false;

  return (
    lower.includes(".jpg") ||
    lower.includes(".jpeg") ||
    lower.includes(".png") ||
    lower.includes(".webp")
  );
}

async function autoAcceptCookies(page) {
  const selectors = [
    'button:has-text("Accept")',
    'button:has-text("Allow all")',
    'button:has-text("OK")',
    'button:has-text("Continue")',
    '[data-qa-action="accept-cookies"]'
  ];

  for (const selector of selectors) {
    try {
      const btn = page.locator(selector).first();
      await btn.waitFor({ state: "visible", timeout: 2000 });
      await btn.click();
      console.log(`Clicked cookie button: ${selector}`);
      return;
    } catch {}
  }

  console.log("No cookie popup matched.");
}

async function scrollUntilStable(page, maxRounds = 25) {
  let previousHeight = 0;

  for (let i = 0; i < maxRounds; i++) {
    const currentHeight = await page.evaluate(() => document.body.scrollHeight);
    console.log(`Scroll round ${i + 1}: ${currentHeight}`);

    if (currentHeight === previousHeight) break;
    previousHeight = currentHeight;

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(2500);
  }
}

async function debugCategoryPage(page, label) {
  const info = await page.evaluate(() => {
    return {
      title: document.title,
      url: window.location.href,
      anchorCount: document.querySelectorAll("a").length,
      productLinkCount: document.querySelectorAll("a.product-link").length,
      productGridLinks: document.querySelectorAll("a.product-grid-product__link").length,
      imgCount: document.querySelectorAll("img").length,
      bodyTextSample: document.body.innerText.slice(0, 1200)
    };
  });

  console.log(`\n=== DEBUG FOR ${label} ===`);
  console.log(info);
}

async function extractProductCards(page, fallbackCategory) {
  return await page.evaluate((fallbackCategory) => {
    const seen = new Set();
    const results = [];

    function collectCardImageCandidates(imgEl) {
      if (!imgEl) return [];

      const candidates = [];
      const srcset = imgEl.getAttribute("srcset") || imgEl.getAttribute("data-srcset");
      const dataSrc = imgEl.getAttribute("data-src");
      const src = imgEl.getAttribute("src");

      if (srcset) {
        for (const part of srcset.split(",")) {
          const url = part.trim().split(" ")[0]?.trim();
          if (url) candidates.push(url);
        }
      }

      if (dataSrc) candidates.push(dataSrc);
      if (src) candidates.push(src);

      return candidates;
    }

    const anchors = Array.from(
      document.querySelectorAll(
        'a.product-link.product-grid-product__link, a.product-link._item.product-grid-product-info__name'
      )
    );

    for (const a of anchors) {
      const href = a.getAttribute("href");
      if (!href || seen.has(href)) continue;

      const card =
        a.closest("li") ||
        a.closest("article") ||
        a.closest('[class*="product-grid-product"]') ||
        a.closest("div");

      const text = card?.innerText || a.innerText || "";
      const imgEl = card?.querySelector("img");
      const imageCandidates = collectCardImageCandidates(imgEl);

      const title =
        card?.querySelector("h3")?.textContent?.trim() ||
        a.getAttribute("aria-label") ||
        text.split("\n").find(Boolean)?.trim() ||
        null;

      const priceText =
        card?.querySelector('[data-qa-qualifier="price-amount-current"]')?.textContent?.trim() ||
        text.match(/\$ ?\d+(?:\.\d{2})?/)?.[0] ||
        null;

      results.push({
        href,
        title,
        priceText,
        imageCandidates,
        category: fallbackCategory
      });

      seen.add(href);
    }

    return results;
  }, fallbackCategory);
}

async function scrapeProductDetail(context, productUrl, productId) {
  const page = await context.newPage();

  try {
    await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(3000);

    return await page.evaluate((productId) => {
      function getText(selectors) {
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el?.textContent?.trim()) return el.textContent.trim();
        }
        return null;
      }

      function getAllText(selectors) {
        for (const sel of selectors) {
          const vals = Array.from(document.querySelectorAll(sel))
            .map(el => el.textContent?.trim())
            .filter(Boolean);
          if (vals.length) return vals;
        }
        return [];
      }

      function collectImageCandidates() {
        const candidates = [];

        const metaOg = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
        if (metaOg) candidates.push(metaOg);

        const imgs = Array.from(document.querySelectorAll("img"));
        for (const img of imgs) {
          const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset");
          const dataSrc = img.getAttribute("data-src");
          const src = img.getAttribute("src");

          if (srcset) {
            for (const part of srcset.split(",")) {
              const url = part.trim().split(" ")[0]?.trim();
              if (url) candidates.push(url);
            }
          }

          if (dataSrc) candidates.push(dataSrc);
          if (src) candidates.push(src);
        }

        return [...new Set(candidates)];
      }

      const title = getText([
        "h1",
        '[data-qa-qualifier="product-detail-info-name"]',
        '[class*="product-name"]'
      ]);

      const priceText = getText([
        '[data-qa-qualifier="price-amount-current"]',
        '[class*="money-amount__main"]',
        '[class*="price"]'
      ]);

      const color = getText([
        '[data-qa-qualifier="color-name"]',
        '[class*="color-name"]'
      ]);

      const sizes = getAllText([
        'button[data-qa-action*="size"] span',
        '[class*="size-selector"] button',
        '[class*="size-list"] button'
      ]).filter(s => /^(XXS|XS|S|M|L|XL|XXL|XXXL|\d+)$/.test(s));

      const imageCandidates = collectImageCandidates();

      return {
        product_id: String(productId),
        brand: "Zara",
        product_name: title,
        price_text: priceText,
        imageCandidates,
        product_url: window.location.href,
        color,
        sizes: [...new Set(sizes)]
      };
    }, productId);
  } finally {
    await page.close();
  }
}

function pickBestImage(detailCandidates, cardCandidates) {
  const all = [
    ...(detailCandidates || []),
    ...(cardCandidates || [])
  ];

  for (const candidate of all) {
    if (isGoodZaraImage(candidate)) {
      return candidate;
    }
  }

  return null;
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

      await autoAcceptCookies(page);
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

        try {
          const detail = await scrapeProductDetail(context, productUrl, nextId++);
          const bestImage = pickBestImage(detail.imageCandidates, card.imageCandidates);

          const item = {
            product_id: detail.product_id,
            brand: "Zara",
            product_name: detail.product_name || card.title || null,
            price: normalizePrice(detail.price_text || card.priceText),
            price_text: detail.price_text || card.priceText || null,
            image_url: bestImage,
            product_url: detail.product_url || productUrl,
            normalized_product_url: normalizedProductUrl,
            category: detail.product_url ? slugToCategory(detail.product_url) : card.category,
            color: detail.color || null,
            sizes: detail.sizes || [],
            scraped_at: new Date().toISOString()
          };

          if (item.product_name && item.product_url) {
            allProducts.push(item);
            saveProducts(allProducts);
            console.log(`Saved: ${item.product_name} | image: ${item.image_url}`);
          } else {
            console.log(`Skipped incomplete item: ${productUrl}`);
          }
        } catch (err) {
          console.log(`Failed: ${productUrl}`);
          console.log(err.message);
        }

        await page.waitForTimeout(800);
      }
    }

    console.log(`\nDone. Saved ${allProducts.length} total products to zara-products.json`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});