const mongoose = require('mongoose');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '../.env') });

async function run() {
  console.log('Testing connection to:', process.env.MONGO_URI);
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });
    console.log('Successfully connected to MongoDB!');
    
    console.log('Sending ping request...');
    const admin = conn.connection.db.admin();
    const result = await admin.ping();
    console.log('Ping result:', result);
    
    process.exit(0);
  } catch (error) {
    console.error('Connection/Query failed with error:', error);
    process.exit(1);
  }
}

run();
