const mongoose = require('mongoose');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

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
