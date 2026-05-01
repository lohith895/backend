require('dotenv').config();
const mongoose = require('mongoose');
const uri = process.env.MONGO_URI;

async function run() {
    try {
        await mongoose.connect(uri);
        const p = await mongoose.connection.db.collection('menus').findOne({name: /Chukkakoora/i});
        if (p) {
            console.log('--- FOUND ---');
            console.log('Name:', p.name);
            console.log('Image:', p.image);
            console.log('Photos:', JSON.stringify(p.photos));
        } else {
            console.log('--- NOT FOUND ---');
        }
    } catch (e) {
        console.error(e);
    } finally {
        await mongoose.disconnect();
        process.exit(0);
    }
}

run();
