import { db } from "../../src/db/database";
import { buildBudgetOutfit } from "../../src/services/outfitBuilderService";

console.log("Testing direct database query...");

const directRows = db.prepare(`
  SELECT brand, product_name, price, category, color
  FROM products
  WHERE LOWER(category) LIKE ?
     OR LOWER(product_name) LIKE ?
  LIMIT 5
`).all("%dresses%", "%dress%");

console.log("Direct query result:");
console.table(directRows);

console.log("Testing outfit builder...");

const outfit = buildBudgetOutfit({
  budget: 150,
  items: ["dress"],
});

console.log("Outfit result:");
console.log(JSON.stringify(outfit, null, 2));