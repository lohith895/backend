const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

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
