const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

async function auditImages() {
    try {
        await mongoose.connect(uri);
        const businesses = await mongoose.connection.db.collection('businesses').find({ 
            status: 'published', 
            showToCustomers: { $ne: false } 
        }).toArray();
        const businessIds = businesses.map(b => b._id);
        const products = await mongoose.connection.db.collection('menus').find({
            businessId: { $in: businessIds },
            inStock: true
        }).toArray();
        
        const productsWithImages = products.filter(p => p.image || (p.photos && p.photos.length > 0));
        console.log(`Visible products WITH images: ${productsWithImages.length}`);
        
        productsWithImages.slice(0, 10).forEach(p => {
            const photo = p.image || (p.photos && p.photos[0]);
            console.log(`- ${p.name}: ${photo}`);
        });
        
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

auditImages();
