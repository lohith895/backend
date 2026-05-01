const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

async function updateNewArrivals() {
    try {
        await mongoose.connect(uri);
        console.log('Connected to MongoDB');
        const Menu = mongoose.connection.db.collection('menus');
        
        // Update New Arrivals
        await Menu.updateOne({ name: 'sample' }, { $set: { image: 'uploads/category-grocery.jpeg' } });
        await Menu.updateOne({ name: 'Gutti vankaya koora' }, { $set: { image: 'uploads/category-restaurant.jpeg' } });
        await Menu.updateOne({ name: 'Capsicum koora' }, { $set: { image: 'uploads/banana.avif' } });
        
        console.log('Successfully updated New Arrival products with local image paths.');
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

updateNewArrivals();
