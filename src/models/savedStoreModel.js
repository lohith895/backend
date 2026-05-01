const mongoose = require('mongoose');

const savedStoreSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        unique: true
    },
    stores: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Business',
        required: true
    }]
}, {
    timestamps: true
});

module.exports = mongoose.model('SavedStore', savedStoreSchema);
