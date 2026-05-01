require('dotenv').config();
const mongoose = require('mongoose');
const uri = process.env.MONGO_URI;

async function auditBestSellers() {
    try {
        await mongoose.connect(uri);
        const products = await mongoose.connection.db.collection('menus').find({ productTags: 'best_seller' }).toArray();
        console.log(`Best sellers found: ${products.length}`);
        products.forEach(p => {
            const photo = p.image || (p.photos && p.photos[0]);
            console.log(`- ${p.name}: ${photo}`);
        });
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

auditBestSellers();
