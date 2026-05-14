const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const JSON_FILE = path.join(__dirname, "../../data/zara-products.json");
const DB_FILE = path.join(__dirname, "../../data/products.db");

function loadProducts() {
  if (!fs.existsSync(JSON_FILE)) {
    throw new Error(`JSON file not found: ${JSON_FILE}`);
  }

  const raw = fs.readFileSync(JSON_FILE, "utf8");
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new Error("zara-products.json must contain an array.");
  }

  return parsed;
}

function main() {
  const products = loadProducts();
  const db = new Database(DB_FILE);

  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id TEXT,
      brand TEXT NOT NULL,
      product_name TEXT,
      price REAL,
      price_text TEXT,
      image_url TEXT,
      product_url TEXT,
      normalized_product_url TEXT NOT NULL UNIQUE,
      category TEXT,
      color TEXT,
      sizes_json TEXT,
      scraped_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_category
    ON products(category);

    CREATE INDEX IF NOT EXISTS idx_products_brand
    ON products(brand);

    CREATE INDEX IF NOT EXISTS idx_products_price
    ON products(price);
  `);

  const upsert = db.prepare(`
    INSERT INTO products (
      product_id,
      brand,
      product_name,
      price,
      price_text,
      image_url,
      product_url,
      normalized_product_url,
      category,
      color,
      sizes_json,
      scraped_at,
      updated_at
    ) VALUES (
      @product_id,
      @brand,
      @product_name,
      @price,
      @price_text,
      @image_url,
      @product_url,
      @normalized_product_url,
      @category,
      @color,
      @sizes_json,
      @scraped_at,
      CURRENT_TIMESTAMP
    )
    ON CONFLICT(normalized_product_url) DO UPDATE SET
      product_id = excluded.product_id,
      brand = excluded.brand,
      product_name = excluded.product_name,
      price = excluded.price,
      price_text = excluded.price_text,
      image_url = excluded.image_url,
      product_url = excluded.product_url,
      category = excluded.category,
      color = excluded.color,
      sizes_json = excluded.sizes_json,
      scraped_at = excluded.scraped_at,
      updated_at = CURRENT_TIMESTAMP
  `);

  const insertMany = db.transaction((items) => {
    for (const item of items) {
      upsert.run({
        product_id: item.product_id ?? null,
        brand: item.brand ?? "Zara",
        product_name: item.product_name ?? null,
        price: typeof item.price === "number" ? item.price : null,
        price_text: item.price_text ?? null,
        image_url: item.image_url ?? null,
        product_url: item.product_url ?? null,
        normalized_product_url:
          item.normalized_product_url || item.product_url || null,
        category: item.category ?? null,
        color: item.color ?? null,
        sizes_json: JSON.stringify(Array.isArray(item.sizes) ? item.sizes : []),
        scraped_at: item.scraped_at ?? null
      });
    }
  });

  insertMany(products);

  const countRow = db.prepare("SELECT COUNT(*) AS count FROM products").get();
  console.log(`Imported ${countRow.count} products into ${DB_FILE}`);

  const preview = db.prepare(`
    SELECT product_name, price, category, color, normalized_product_url
    FROM products
    ORDER BY id DESC
    LIMIT 10
  `).all();

  console.log("\nLast 10 rows:");
  console.table(preview);

  db.close();
}

try {
  main();
} catch (err) {
  console.error("Import failed:");
  console.error(err.message);
  process.exit(1);
}