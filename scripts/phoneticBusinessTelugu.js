require("dotenv").config();
const mongoose = require("mongoose");
const axios = require("axios");
const Business = require("../src/models/businessModel");

async function phoneticTelugu(text) {
  const { data } = await axios.post(
    `https://inputtools.google.com/request?text=${encodeURIComponent(text)}&itc=te-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8`
  );

  if (data[0] === "SUCCESS") {
    return data[1][0][1][0];
  }
  return text;
}

(async () => {
  try {
    console.log("⏳ Connecting to MongoDB...");
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ MongoDB connected");

    // 👇 IMPORTANT: include displayName
    const businesses = await Business.find(
      {},
      { _id: 1, name: 1, displayName: 1 }
    );

    console.log(`🔍 Found ${businesses.length} businesses`);

    let converted = 0;

    for (const b of businesses) {
      const teluguName = await phoneticTelugu(b.name);

      // 👇 ensure object exists
      b.displayName = b.displayName || {};
      b.displayName.te = teluguName;

      await b.save({ validateBeforeSave: false });
 // ✅ THIS IS THE KEY

      console.log(`✅ ${b.name} → ${teluguName}`);
      converted++;
    }

    console.log("──────── SUMMARY ────────");
    console.log(`✅ Converted : ${converted}`);
    console.log("🎉 DONE");

    process.exit(0);
  } catch (err) {
    console.error("❌ Error:", err);
    process.exit(1);
  }
})();
