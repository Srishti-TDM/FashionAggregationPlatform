const path = require("path");
const Database = require("better-sqlite3");

const db = new Database(path.join(__dirname, "../../data/products.db"));

const tableExists = db.prepare(`
  SELECT name
  FROM sqlite_master
  WHERE type = 'table'
    AND name = 'products'
`).get();

if (!tableExists) {
  console.log("\nNo products table found yet.");
  console.log("Run the importer scripts first to create/populate data/products.db.\n");
  db.close();
  process.exit(0);
}

const rows = db.prepare(`
  SELECT brand, COUNT(*) as count
  FROM products
  GROUP BY brand
`).all();

console.log("\n📊 BRAND COUNTS:");
console.table(rows);

db.close();