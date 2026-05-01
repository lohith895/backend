require('dotenv').config();
const mongoose = require('mongoose');
const uri = process.env.MONGO_URI;

async function updateProducts() {
    try {
        await mongoose.connect(uri);
        console.log('Connected to MongoDB');
        const Menu = mongoose.connection.db.collection('menus');
        
        // Update some products to use local images
        await Menu.updateOne({ name: 'sweet1' }, { $set: { image: 'uploads/banana.avif' } });
        await Menu.updateOne({ name: 'sweet2' }, { $set: { image: 'uploads/category-grocery.jpeg' } });
        await Menu.updateOne({ name: 'sweet3' }, { $set: { image: 'uploads/category-restaurant.jpeg' } });
        await Menu.updateOne({ name: 'sweet4' }, { $set: { image: 'uploads/dals-pulses.jpg' } });
        await Menu.updateOne({ name: 'sweet5' }, { $set: { image: 'uploads/foodbanner.jpg' } });
        
        console.log('Successfully updated 5 products with local image paths.');
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

updateProducts();
