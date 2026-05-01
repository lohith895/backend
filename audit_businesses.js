require('dotenv').config();
const mongoose = require('mongoose');
const uri = process.env.MONGO_URI;

async function auditBusinesses() {
    try {
        await mongoose.connect(uri);
        const businesses = await mongoose.connection.db.collection('businesses').find({ status: 'published' }).toArray();
        console.log(`Published businesses: ${businesses.length}`);
        businesses.forEach(b => {
            const img = b.images?.profile || b.images?.logo || 'NONE';
            console.log(`- ${b.name}: ${img}`);
        });
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

auditBusinesses();
