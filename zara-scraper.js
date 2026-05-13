const fs = require("fs");
const { chromium } = require("playwright");

const CATEGORY_URLS = [
  "https://www.zara.com/us/en/woman-dresses-l1066.html",
  "https://www.zara.com/us/en/woman-tops-l1320.html",
  "https://www.zara.com/us/en/woman-pants-l1335.html"
];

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

function slugToCategory(url) {
  const lower = url.toLowerCase();
  if (lower.includes("dress")) return "dresses";
  if (lower.includes("top")) return "tops";
  if (lower.includes("pant")) return "pants";
  return "unknown";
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

async function scrollUntilStable(page, maxRounds = 20) {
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
      productLikeLinks: document.querySelectorAll('a[href*="-p"]').length,
      imgCount: document.querySelectorAll("img").length,
      bodyTextSample: document.body.innerText.slice(0, 1200)
    };
  });

  console.log(`\n=== DEBUG FOR ${label} ===`);
  console.log(info);

  fs.writeFileSync(
    `debug-${label}.html`,
    await page.content(),
    "utf8"
  );

  await page.screenshot({ path: `debug-${label}.png`, fullPage: true });
}

async function extractProductCards(page, fallbackCategory) {
  return await page.evaluate((fallbackCategory) => {
    const seen = new Set();
    const results = [];

    const anchors = Array.from(document.querySelectorAll('a[href*="-p"]'));

    for (const a of anchors) {
      const href = a.getAttribute("href");
      if (!href || seen.has(href)) continue;

      const card = a.closest("li") || a.closest("article") || a.closest("div");
      const text = card?.innerText || a.innerText || "";

      const img =
        card?.querySelector("img")?.getAttribute("src") ||
        card?.querySelector("img")?.getAttribute("data-src") ||
        a.querySelector("img")?.getAttribute("src") ||
        null;

      const title =
        card?.querySelector("h3,h2")?.textContent?.trim() ||
        a.getAttribute("aria-label") ||
        text.split("\n").find(Boolean)?.trim() ||
        null;

      const priceText = text.match(/\$ ?\d+(?:\.\d{2})?/)?.[0] || null;

      results.push({
        href,
        title,
        priceText,
        image: img,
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
    await page.waitForTimeout(2500);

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

      const image =
        document.querySelector('img[src*="static.zara.net"]')?.getAttribute("src") ||
        document.querySelector("img")?.getAttribute("src") ||
        null;

      const sizes = getAllText([
        'button[data-qa-action*="size"] span',
        '[class*="size-selector"] button',
        '[class*="size-list"] button'
      ]).filter(s => /^(XXS|XS|S|M|L|XL|XXL|XXXL|\d+)$/.test(s));

      return {
        product_id: String(productId),
        brand: "Zara",
        product_name: title,
        price_text: priceText,
        image_url: image,
        product_url: window.location.href,
        color,
        sizes: [...new Set(sizes)]
      };
    }, productId);
  } finally {
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({
    headless: false,
    slowMo: 150
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
  });

  const page = await context.newPage();
  const allProducts = [];
  const seenUrls = new Set();
  let nextId = 1;

  for (let i = 0; i < CATEGORY_URLS.length; i++) {
    const categoryUrl = CATEGORY_URLS[i];
    const label = `category-${i + 1}`;

    console.log(`\nScraping category: ${categoryUrl}`);
    await page.goto(categoryUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(5000);

    await autoAcceptCookies(page);
    await page.waitForTimeout(3000);
    await scrollUntilStable(page);
    await debugCategoryPage(page, label);

    const fallbackCategory = slugToCategory(categoryUrl);
    const cards = await extractProductCards(page, fallbackCategory);

    console.log(`Found ${cards.length} product-like links on ${categoryUrl}`);

    for (const card of cards.slice(0, 10)) {
      const productUrl = absoluteUrl(card.href);
      if (!productUrl || seenUrls.has(productUrl)) continue;
      seenUrls.add(productUrl);

      try {
        const detail = await scrapeProductDetail(context, productUrl, nextId++);

        const item = {
          product_id: detail.product_id,
          brand: "Zara",
          product_name: detail.product_name || card.title || null,
          price: normalizePrice(detail.price_text || card.priceText),
          image_url: detail.image_url || card.image || null,
          product_url: detail.product_url || productUrl,
          category: card.category,
          color: detail.color || null,
          sizes: detail.sizes || []
        };

        if (item.product_name && item.product_url) {
          allProducts.push(item);
          console.log(`Saved: ${item.product_name}`);
        } else {
          console.log(`Skipped incomplete item: ${productUrl}`);
        }
      } catch (err) {
        console.log(`Failed: ${productUrl}`);
        console.log(err.message);
      }
    }
  }

  fs.writeFileSync("zara-products.json", JSON.stringify(allProducts, null, 2));
  console.log(`\nDone. Saved ${allProducts.length} products to zara-products.json`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});