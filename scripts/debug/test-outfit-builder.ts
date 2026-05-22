import { buildBudgetOutfit } from "../../src/services/outfitBuilderService";

const outfit = buildBudgetOutfit({
  budget: 150,
  items: ["tops", "pants"],
  colors: ["black"],
});

console.log("FINAL OUTFIT:");
console.log(JSON.stringify(outfit, null, 2));