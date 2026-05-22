import Database from "better-sqlite3";
import path from "path";

const dbPath = path.join(process.cwd(), "data", "products.db");

console.log("Using database:", dbPath);

export const db = new Database(dbPath);