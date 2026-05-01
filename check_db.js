const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

async function checkProducts() {
    try {
        await mongoose.connect(uri);
        console.log('Connected to MongoDB');
        const products = await mongoose.connection.db.collection('menus').find({}).limit(10).toArray();
        console.log('Products found:', products.length);
        products.forEach(p => {
            console.log(`- Name: ${p.name}, Image: ${p.image}, Photos: ${p.photos}`);
        });
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

checkProducts();
