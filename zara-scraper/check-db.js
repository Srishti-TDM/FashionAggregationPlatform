const Database = require("better-sqlite3");

const db = new Database("data/products.db");

const rows = db.prepare(`
  SELECT brand, COUNT(*) as count
  FROM products
  GROUP BY brand
`).all();

console.log("\n📊 BRAND COUNTS:");
console.table(rows);

db.close();