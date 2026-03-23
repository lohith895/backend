const mongoose = require("mongoose");
require("dotenv").config();
const Menu = require("../models/menuModel");

async function run() {
  await mongoose.connect(process.env.MONGO_URI);

  console.log("Backfilling masterId for old records...");
  
  const result = await Menu.updateMany(
    { masterId: { $exists: false } }, 
    [
      { $set: { masterId: "$_id" } }
    ]
  );

  console.log("Done");
  console.log("Matched:", result.matchedCount || result.n);
  console.log("Updated:", result.modifiedCount || result.nModified);
  
  mongoose.disconnect();
}

run().catch(err => console.error(err));
