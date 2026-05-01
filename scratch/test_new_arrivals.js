const mongoose = require('mongoose');
const { getNewArrivals } = require('../src/controllers/productController');
const uri = 'mongodb+srv://info:b2b2025@cluster0.sybc2wo.mongodb.net/b2b_production?retryWrites=true&w=majority';

async function test() {
    try {
        await mongoose.connect(uri);
        console.log('Connected to MongoDB');
        
        const req = { query: { limit: 10 } };
        const res = {
            json: (data) => {
                console.log('API Result:');
                data.forEach(p => console.log(`${p.name}: ${p.image}`));
                process.exit(0);
            },
            status: (code) => ({
                json: (err) => {
                    console.error('Error:', code, err);
                    process.exit(1);
                }
            })
        };
        
        await getNewArrivals(req, res);
    } catch (error) {
        console.error('Test failed:', error);
        process.exit(1);
    }
}

test();
