const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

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
