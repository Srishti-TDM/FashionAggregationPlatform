const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const JSON_FILE = path.join(__dirname, "../../data/mango-products.json");
const DB_FILE = path.join(__dirname, "../../data/products.db");

function safeString(value) {
  if (value == null) return null;
  const str = String(value).trim();
  return str.length ? str : null;
}

function safeNumber(value) {
  if (value == null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function safeJson(value) {
  if (value == null) return JSON.stringify([]);
  if (Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify([value]);
}

function loadProducts() {
  if (!fs.existsSync(JSON_FILE)) {
    throw new Error(`Could not find JSON file: ${JSON_FILE}`);
  }

  const raw = fs.readFileSync(JSON_FILE, "utf8");
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new Error("Expected mango-products.json to contain an array.");
  }

  return parsed;
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,

      brand TEXT NOT NULL,
      source TEXT,
      source_product_id TEXT,

      product_name TEXT,
      price REAL,
      price_text TEXT,

      image_url TEXT,
      product_url TEXT,
      normalized_product_url TEXT,

      category TEXT,
      color TEXT,
      sizes_json TEXT,
      description TEXT,

      scraped_at TEXT,
      inserted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_brand_normalized_url
    ON products(brand, normalized_product_url);

    CREATE INDEX IF NOT EXISTS idx_products_brand
    ON products(brand);

    CREATE INDEX IF NOT EXISTS idx_products_name
    ON products(product_name);

    CREATE INDEX IF NOT EXISTS idx_products_image_url
    ON products(image_url);

    CREATE INDEX IF NOT EXISTS idx_products_product_url
    ON products(product_url);
  `);
}

function importProducts(db, products) {
  const insertOrUpdate = db.prepare(`
    INSERT INTO products (
      brand,
      source,
      source_product_id,
      product_name,
      price,
      price_text,
      image_url,
      product_url,
      normalized_product_url,
      category,
      color,
      sizes_json,
      description,
      scraped_at
    ) VALUES (
      @brand,
      @source,
      @source_product_id,
      @product_name,
      @price,
      @price_text,
      @image_url,
      @product_url,
      @normalized_product_url,
      @category,
      @color,
      @sizes_json,
      @description,
      @scraped_at
    )
    ON CONFLICT(brand, normalized_product_url) DO UPDATE SET
      source = excluded.source,
      source_product_id = excluded.source_product_id,
      product_name = excluded.product_name,
      price = excluded.price,
      price_text = excluded.price_text,
      image_url = excluded.image_url,
      product_url = excluded.product_url,
      category = excluded.category,
      color = excluded.color,
      sizes_json = excluded.sizes_json,
      description = excluded.description,
      scraped_at = excluded.scraped_at,
      updated_at = CURRENT_TIMESTAMP
  `);

  const insertFallback = db.prepare(`
    INSERT INTO products (
      brand,
      source,
      source_product_id,
      product_name,
      price,
      price_text,
      image_url,
      product_url,
      normalized_product_url,
      category,
      color,
      sizes_json,
      description,
      scraped_at
    ) VALUES (
      @brand,
      @source,
      @source_product_id,
      @product_name,
      @price,
      @price_text,
      @image_url,
      @product_url,
      @normalized_product_url,
      @category,
      @color,
      @sizes_json,
      @description,
      @scraped_at
    )
  `);

  const findExistingFallback = db.prepare(`
    SELECT id
    FROM products
    WHERE brand = ?
      AND (
        (product_url IS NOT NULL AND product_url = ?)
        OR (
          product_name IS NOT NULL AND product_name = ?
          AND IFNULL(color, '') = IFNULL(?, '')
          AND IFNULL(price_text, '') = IFNULL(?, '')
        )
      )
    LIMIT 1
  `);

  const updateFallback = db.prepare(`
    UPDATE products
    SET
      source = @source,
      source_product_id = @source_product_id,
      product_name = @product_name,
      price = @price,
      price_text = @price_text,
      image_url = @image_url,
      product_url = @product_url,
      normalized_product_url = @normalized_product_url,
      category = @category,
      color = @color,
      sizes_json = @sizes_json,
      description = @description,
      scraped_at = @scraped_at,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `);

  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  const run = db.transaction((items) => {
    for (const raw of items) {
      const row = {
        brand: safeString(raw.brand) || "Mango",
        source: "mango",
        source_product_id: safeString(raw.product_id),
        product_name: safeString(raw.product_name),
        price: safeNumber(raw.price),
        price_text: safeString(raw.price_text),
        image_url: safeString(raw.image_url),
        product_url: safeString(raw.product_url),
        normalized_product_url: safeString(raw.normalized_product_url),
        category: safeString(raw.category),
        color: safeString(raw.color),
        sizes_json: safeJson(raw.sizes),
        description: safeString(raw.description),
        scraped_at: safeString(raw.scraped_at)
      };

      if (!row.product_name && !row.product_url) {
        skipped++;
        continue;
      }

      if (row.normalized_product_url) {
        const before = db.prepare(`
          SELECT id
          FROM products
          WHERE brand = ? AND normalized_product_url = ?
          LIMIT 1
        `).get(row.brand, row.normalized_product_url);

        insertOrUpdate.run(row);

        if (before) updated++;
        else inserted++;
        continue;
      }

      const existing = findExistingFallback.get(
        row.brand,
        row.product_url,
        row.product_name,
        row.color,
        row.price_text
      );

      if (existing) {
        updateFallback.run({ ...row, id: existing.id });
        updated++;
      } else {
        insertFallback.run(row);
        inserted++;
      }
    }
  });

  run(products);

  return { inserted, updated, skipped };
}

function printSummary(db) {
  const total = db.prepare(`SELECT COUNT(*) AS count FROM products`).get();
  const byBrand = db.prepare(`
    SELECT brand, COUNT(*) AS count
    FROM products
    GROUP BY brand
    ORDER BY brand
  `).all();

  console.log("\nDatabase summary:");
  console.log(`Total products: ${total.count}`);
  for (const row of byBrand) {
    console.log(`- ${row.brand}: ${row.count}`);
  }
}

function main() {
  const products = loadProducts();
  console.log(`Loaded ${products.length} Mango products from JSON.`);

  const db = new Database(DB_FILE);
  db.pragma("journal_mode = WAL");

  try {
    ensureSchema(db);
    const result = importProducts(db, products);

    console.log(`Inserted: ${result.inserted}`);
    console.log(`Updated: ${result.updated}`);
    console.log(`Skipped: ${result.skipped}`);

    printSummary(db);

    console.log(`\nDone. Imported Mango data into: ${DB_FILE}`);
  } finally {
    db.close();
  }
}

main();