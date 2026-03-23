require("dotenv").config();
const mongoose = require("mongoose");
const Menu = require("../src/models/menuModel");

(async () => {
  try {
    console.log("⏳ Connecting to DB...");
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ DB connected");

    const res = await Menu.updateMany(
      {},
      { $set: { searchKeys: [] } }
    );

    console.log(`🧹 Cleared searchKeys for ${res.modifiedCount} products`);
    process.exit(0);
  } catch (err) {
    console.error("❌ Error:", err);
    process.exit(1);
  }
})();
