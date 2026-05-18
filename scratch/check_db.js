const mongoose = require('mongoose');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '../.env') });

const Business = require('../src/models/businessModel');

async function checkDatabase() {
    try {
        console.log('Connecting to:', process.env.MONGO_URI);
        // Clean up the URI if it's concatenated
        let uri = process.env.MONGO_URI;
        if (uri.includes('mongodb+srv://') && uri.lastIndexOf('mongodb+srv://') > 0) {
            uri = uri.substring(uri.lastIndexOf('mongodb+srv://'));
        }
        console.log('Using Cleaned URI:', uri);

        await mongoose.connect(uri);
        console.log('Connected to MongoDB');

        const businesses = await Business.find({});
        console.log(`Total Businesses found: ${businesses.length}`);

        const published = businesses.filter(b => b.status === 'published');
        console.log(`Published Businesses: ${published.length}`);

        published.forEach(b => {
            console.log(`- Name: ${b.name}, Status: ${b.status}, Location: ${JSON.stringify(b.location)}, ShowToCustomers: ${b.showToCustomers}`);
        });

        process.exit(0);
    } catch (err) {
        console.error('Error:', err);
        process.exit(1);
    }
}

checkDatabase();
