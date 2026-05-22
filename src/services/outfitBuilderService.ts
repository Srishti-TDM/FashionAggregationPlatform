import { db } from "../db/database";
import { Product } from "../models/product";

export interface OutfitOptions {
  budget: number;
  items: string[];
  colors?: string[];
  keywords?: string[];
}

function normalizeCategory(item: string): string {
  const lower = item.toLowerCase();

  if (lower === "dress" || lower === "dresses") return "dresses";
  if (lower === "top" || lower === "tops") return "tops";
  if (
    lower === "pant" ||
    lower === "pants" ||
    lower === "bottom" ||
    lower === "bottoms"
  ) {
    return "pants";
  }
  if (lower === "jacket" || lower === "jackets") return "jackets";

  return lower;
}

function matchesColor(product: Product, colors: string[]): boolean {
  if (!colors || colors.length === 0) return true;

  const colorText = (product.color || "").toLowerCase();

  return colors.some((color) => colorText.includes(color.toLowerCase()));
}

function matchesKeywords(product: Product, keywords: string[]): boolean {
  if (!keywords || keywords.length === 0) return true;

  const name = (product.product_name || "").toLowerCase();

  return keywords.some((keyword) => name.includes(keyword.toLowerCase()));
}

function removeDuplicateProducts(products: Product[]): Product[] {
  const seen = new Set<string>();

  return products.filter((product) => {
    const key = product.product_url || `${product.brand}-${product.product_name}-${product.color}`;

    if (seen.has(key)) return false;

    seen.add(key);
    return true;
  });
}

export function buildBudgetOutfit(opts: OutfitOptions): Product[] {
  const { budget, items, colors = [], keywords = [] } = opts;

  if (!budget || !items || items.length === 0) {
    return [];
  }

  const outfit: Product[] = [];
  let remaining = budget;

  const stmt = db.prepare(`
    SELECT brand, product_name, price, price_text, image_url, product_url, category, color
    FROM products
    WHERE category = ?
      AND price IS NOT NULL
      AND price <= ?
    ORDER BY price ASC
    LIMIT 100
  `);

  for (const item of items) {
    const category = normalizeCategory(item);

    let rows = stmt.all(category, remaining) as Product[];

    rows = removeDuplicateProducts(rows);

    const filteredRows = rows.filter((product) => {
      return (
        matchesColor(product, colors) &&
        matchesKeywords(product, keywords)
      );
    });

    const chosen = filteredRows[0];

    if (chosen) {
      outfit.push(chosen);
      remaining -= chosen.price;
    }
  }

  return outfit;
}