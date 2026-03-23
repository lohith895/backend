require("dotenv").config();
const mongoose = require("mongoose");
const Menu = require("../src/models/menuModel");

async function run() {
  try {
    console.log("🔌 Connecting to MongoDB...");
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ MongoDB connected");

    // Add name_te as empty string ONLY if it does not exist
    const result = await Menu.updateMany(
      { name_te: { $exists: false } },
      { $set: { name_te: "" } },
      { runValidators: false }
    );

    console.log("🎉 DONE");
    console.log("🆕 Documents updated:", result.modifiedCount);

    process.exit(0);
  } catch (err) {
    console.error("❌ Script failed:", err);
    process.exit(1);
  }
}

run();
