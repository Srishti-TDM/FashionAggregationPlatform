const path = require("path");
const Database = require("better-sqlite3");
const OpenAI = require("openai");

const db = new Database(path.join(__dirname, "../../data/products.db"));

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY.");
  process.exit(1);
}

function buildSearchText(product) {
  const sizes = (() => {
    try {
      const arr = JSON.parse(product.sizes_json || "[]");
      return Array.isArray(arr) ? arr.join(", ") : "";
    } catch {
      return "";
    }
  })();

  return [
    product.brand || "",
    product.product_name || "",
    product.category || "",
    product.color || "",
    product.price_text || "",
    sizes ? `sizes: ${sizes}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

async function main() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_embeddings (
      product_db_id INTEGER PRIMARY KEY,
      embedding_model TEXT NOT NULL,
      embedding_json TEXT NOT NULL,
      search_text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_db_id) REFERENCES products(id) ON DELETE CASCADE
    );
  `);

  const products = db.prepare(`
    SELECT id, brand, product_name, category, color, price_text, sizes_json
    FROM products
    WHERE product_name IS NOT NULL
    ORDER BY id ASC
  `).all();

  const existing = new Set(
    db.prepare(`SELECT product_db_id FROM product_embeddings`).all().map(r => r.product_db_id)
  );

  const pending = products.filter(p => !existing.has(p.id));

  console.log(`Products total: ${products.length}`);
  console.log(`Already embedded: ${existing.size}`);
  console.log(`Pending: ${pending.length}`);

  if (!pending.length) {
    console.log("Nothing to embed.");
    db.close();
    return;
  }

  const insert = db.prepare(`
    INSERT INTO product_embeddings (
      product_db_id,
      embedding_model,
      embedding_json,
      search_text,
      updated_at
    ) VALUES (
      @product_db_id,
      @embedding_model,
      @embedding_json,
      @search_text,
      CURRENT_TIMESTAMP
    )
    ON CONFLICT(product_db_id) DO UPDATE SET
      embedding_model = excluded.embedding_model,
      embedding_json = excluded.embedding_json,
      search_text = excluded.search_text,
      updated_at = CURRENT_TIMESTAMP
  `);

  const tx = db.transaction((rows) => {
    for (const row of rows) {
      insert.run(row);
    }
  });

  const MODEL = "text-embedding-3-small";
  const BATCH_SIZE = 50;

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE);
    const inputs = batch.map(buildSearchText);

    console.log(`Embedding batch ${Math.floor(i / BATCH_SIZE) + 1} (${batch.length} items)...`);

    const response = await client.embeddings.create({
      model: MODEL,
      input: inputs,
    });

    const rows = batch.map((product, idx) => ({
      product_db_id: product.id,
      embedding_model: MODEL,
      embedding_json: JSON.stringify(Array.from(response.data[idx].embedding)),
      search_text: inputs[idx],
    }));

    tx(rows);
  }

  const count = db.prepare(`SELECT COUNT(*) AS count FROM product_embeddings`).get();
  console.log(`Done. Stored ${count.count} embeddings.`);

  db.close();
}

main().catch((err) => {
  console.error(err);
  db.close();
  process.exit(1);
});