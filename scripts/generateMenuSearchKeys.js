require("dotenv").config();
const mongoose = require("mongoose");
const Menu = require("../src/models/menuModel");
const buildSearchKeys = require("../src/utils/buildSearchKeys");

async function run() {
  try {
    console.log("🔌 Connecting to MongoDB...");
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ MongoDB connected");

    const cursor = Menu.find({
      name: { $exists: true, $ne: "" },
    }).cursor();

    let processed = 0;
    let skipped = 0;
    let failed = 0;

    for (
      let item = await cursor.next();
      item != null;
      item = await cursor.next()
    ) {
      // Skip already indexed
      if (item.searchKeys && item.searchKeys.length > 1) {
        skipped++;
        continue;
      }

      console.log(`➡️ Processing: ${item.name}`);

      try {
        const keys = await buildSearchKeys(item.name);

        // Skip empty result (Telugu items)
        if (!keys || keys.length === 0) {
          skipped++;
          continue;
        }

        // 🔥 SAFE UPDATE (no schema validation)
        await Menu.updateOne(
          { _id: item._id },
          { $set: { searchKeys: keys } },
          { runValidators: false }
        );

        console.log(`✅ Saved: ${keys.join(", ")}`);
        processed++;
      } catch (err) {
        console.error(`❌ Failed for "${item.name}":`, err.message);
        failed++;
      }
    }

    console.log("🎉 DONE");
    console.log(`✅ Updated: ${processed}`);
    console.log(`⏭️ Skipped: ${skipped}`);
    console.log(`❌ Failed: ${failed}`);

    process.exit(0);
  } catch (err) {
    console.error("❌ Script failed:", err);
    process.exit(1);
  }
}

run();
