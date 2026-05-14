const Database = require("better-sqlite3");
const db = new Database("zara-products.db");

// Example queries

console.log("\n💃 Dresses under $80:");
const dresses = db.prepare(`
  SELECT product_name, price, color
  FROM products
  WHERE category = 'dresses' AND price < 80
  LIMIT 10
`).all();

console.table(dresses);


console.log("\n🖤 Black items:");
const blackItems = db.prepare(`
  SELECT product_name, price, category
  FROM products
  WHERE LOWER(color) LIKE '%black%'
  LIMIT 10
`).all();

console.table(blackItems);


console.log("\n👕 Items with size M:");
const sizeM = db.prepare(`
  SELECT product_name, price, category
  FROM products
  WHERE sizes_json LIKE '%M%'
  LIMIT 10
`).all();

console.table(sizeM);


db.close();