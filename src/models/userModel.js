const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    username: { type: String, required: true },
    email: { type: String, unique: true, sparse: true },
    password: { type: String }, // Optional - for email+password users
    phone: { type: String, unique: true, sparse: true },
    image: { type: String, default: 'https://cdn-icons-png.flaticon.com/512/4140/4140037.png' },
    role: { type: String, enum: ['admin', 'user', 'guest'], default: 'user' },
    firebaseUid: { type: String, unique: true, sparse: true }, // Firebase UID for storage
    isPhoneVerified: { type: Boolean, default: false },
    isEmailVerified: { type: Boolean, default: false }
}, {
    timestamps: true
});

// Hash password before saving (only if password is provided and modified)
userSchema.pre('save', async function(next) {
    // Only hash if password exists and is modified
    if (!this.password || !this.isModified('password')) {
        return next();
    }
    
    try {
        const salt = await bcrypt.genSalt(10);
        this.password = await bcrypt.hash(this.password, salt);
        next();
    } catch (error) {
        next(error);
    }
});

// Method to compare password for login
userSchema.methods.matchPassword = async function(enteredPassword) {
    if (!this.password) {
        return false;
    }
    return await bcrypt.compare(enteredPassword, this.password);
};

// Ensure at least one contact method exists
userSchema.pre('save', function(next) {
    if (!this.email && !this.phone) {
        next(new Error('Either email or phone number is required'));
    }
    next();
});

module.exports = mongoose.model('User', userSchema);