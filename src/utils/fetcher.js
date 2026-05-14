"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchJSON = fetchJSON;
const axios_1 = __importDefault(require("axios"));
async function fetchJSON(url) {
    try {
        const response = await axios_1.default.get(url, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
            }
        });
        return response.data;
    }
    catch (error) {
        console.error("Error fetching data:", error);
        throw error;
    }
}
