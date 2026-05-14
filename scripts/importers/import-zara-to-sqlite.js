const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const db = new Database(path.join(__dirname, "../../data/products.db"));

const data = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../data/zara-products.json"), "utf-8")
);
console.log(`Loaded ${data.length} Zara products`);

const stmt = db.prepare(`
  INSERT INTO products (
    brand,
    product_name,
    price,
    price_text,
    image_url,
    product_url,
    category,
    color
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

let inserted = 0;

for (const p of data) {
  try {
    stmt.run(
      p.brand,
      p.product_name,
      p.price,
      p.price_text,
      p.image_url,
      p.product_url,
      p.category,
      p.color
    );
    inserted++;
  } catch (e) {
    // ignore duplicates
  }
}

console.log(`Inserted Zara: ${inserted}`);
db.close();