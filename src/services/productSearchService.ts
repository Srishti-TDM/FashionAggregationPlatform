import { db } from "../db/database";

export function searchProducts(query: string) {
  const search = `%${query}%`;

  return db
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