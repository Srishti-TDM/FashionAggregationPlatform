"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.searchProducts = searchProducts;
const database_1 = require("../db/database");
function searchProducts(query) {
    const search = `%${query}%`;
    return database_1.db
        .prepare(`
      SELECT *
      FROM products
      WHERE product_name LIKE ?
         OR brand LIKE ?
         OR category LIKE ?
         OR color LIKE ?
      LIMIT 50
    `)
        .all(search, search, search, search);
}
