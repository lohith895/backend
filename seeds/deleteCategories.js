import mongoose from "mongoose";
import dotenv from "dotenv";
import Category from "../src/models/categoryModel.js";

// Load env
dotenv.config();

const { MONGO_URI } = process.env;

if (!MONGO_URI) {
  console.error("❌ MONGO_URI not found");
  process.exit(1);
}

async function run() {
  try {
    await mongoose.connect(MONGO_URI);
    console.log("✅ Connected to DB:", mongoose.connection.name);

    const result = await Category.deleteMany({});
    console.log(`🧹 Deleted categories: ${result.deletedCount}`);

    process.exit(0);
  } catch (err) {
    console.error("❌ Delete failed:", err);
    process.exit(1);
  }
}

run();
