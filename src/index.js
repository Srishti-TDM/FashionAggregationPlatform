"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const seedProducts_1 = require("./data/seedProducts");
async function run() {
    console.log("Fashion Aggregator Starting...");
    console.log("Loaded products:", seedProducts_1.seedProducts.length);
    console.log(seedProducts_1.seedProducts);
}
run();
