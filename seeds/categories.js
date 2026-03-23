import mongoose from "mongoose";
import dotenv from "dotenv";
import Category from "../src/models/categoryModel.js";
import { CATEGORY_DATA } from "./CategoryData.js";

// Load .env
dotenv.config();

const { MONGO_URI } = process.env;

if (!MONGO_URI) {
  console.error("❌ MONGO_URI not found in .env");
  process.exit(1);
}

async function seed() {
  try {
    await mongoose.connect(MONGO_URI);
    console.log("✅ MongoDB connected");

    for (const [businessType, categories] of Object.entries(CATEGORY_DATA)) {
      for (const [categoryKey, subcategories] of Object.entries(categories)) {

        // 🔹 Insert / Update MAIN CATEGORY
        await Category.updateOne(
          {
            businessType,
            key: categoryKey,
          },
          {
            businessType,
            key: categoryKey,
            name: categoryKey.replace(/-/g, " "),
            parentKey: null,
            isCustom: false,
          },
          { upsert: true }
        );

        // 🔹 Insert / Update SUBCATEGORIES
        for (const subKey of subcategories) {
          await Category.updateOne(
            {
              businessType,
              key: subKey,
            },
            {
              businessType,
              key: subKey,
              name: subKey.replace(/-/g, " "),
              parentKey: categoryKey,
              isCustom: false,
            },
            { upsert: true }
          );
        }
      }
    }

    console.log("🎉 Categories seeded successfully");
    process.exit(0);

  } catch (error) {
    console.error("❌ Error seeding categories:", error);
    process.exit(1);
  }
}

seed();
