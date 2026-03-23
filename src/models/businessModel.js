const mongoose = require('mongoose');

const businessSchema = new mongoose.Schema({
    owner: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    name: {
        type: String,
        required: true
    },
    displayName: {
    te: {
        type: String
    }
    },
    description: {
        type: String,
    },
    serviceType: {
        type: String,
        enum: ['delivery', 'pickup', 'both', 'dineOut'],
        default: 'delivery'
    },
    // Who handles delivery when both pickup and delivery are offered
    deliveryHandledBy: {
        type: String,
        enum: ['owner', 'platform', 'per_order', null],
        default: null,
        required: function () {
            return this.serviceType === 'both' || this.serviceType === 'delivery';
        },
        set: function (v) {
            // If pickup-only, ignore incoming empty string
            if (this.serviceType === 'pickup' && (v === '' || v === undefined)) {
                return null;
            }
            return v;
        }
    },

    // Accepted payment modes for orders (granular by service type)
    paymentModesAccepted: {
        type: [String],
        enum: ['PICKUP_COD', 'PICKUP_ONLINE', 'DELIVERY_COD', 'DELIVERY_ONLINE'],
        default: []
    },
    ownerName: {
        type: String,
        required: true
    },
    sameAsOwnerPhone: {
        type: Boolean,
        default: false
    },
    whatsappUpdates: {
        type: Boolean,
        default: false
    },
    type: {
        type: String
    },
    address: {
        streetAddress: { type: String },
        city: { type: String },
        state: { type: String },
        country: { type: String, default: "india" },
        pinCode: { type: String }
    },
    location: {
        lat: {
            type: Number,
            required: true
        },
        lng: {
            type: Number,
            required: true
        }
    },


    contact: {
        primaryPhone: String,
        whatsappNumber: String,
        email: String,
        website: String
    },
    operatingHours: {
        defaultOpenTime: String,
        defaultCloseTime: String,
        timeSlots: {
            monday: { isOpen: Boolean, openTime: String, closeTime: String },
            tuesday: { isOpen: Boolean, openTime: String, closeTime: String },
            wednesday: { isOpen: Boolean, openTime: String, closeTime: String },
            thursday: { isOpen: Boolean, openTime: String, closeTime: String },
            friday: { isOpen: Boolean, openTime: String, closeTime: String },
            saturday: { isOpen: Boolean, openTime: String, closeTime: String },
            sunday: { isOpen: Boolean, openTime: String, closeTime: String }
        }
    },
    images: {
        profile: String,
        panCard: String,
        gst: String,
        fssai: String
    },
    usBusinessInfo: {
        ein: { type: String, default: null },
        stateTaxId: { type: String, default: null },
        businessLicense: { type: String, default: null },
        w9: { type: String, default: null }
    },

    country: {
        type: String,
        enum: ["india", "usa"],
        required: true
    },

    taxConfig: {
        enabled: {
            type: Boolean,
            default: false
        },

        country: {
            type: String,
            enum: ["india", "usa"],
            required: function () {
            return this.taxConfig?.enabled === true;
            }
        },

        state: {
            type: String,
            uppercase: true,
            trim: true,
            required: function () {
            return this.taxConfig?.enabled === true &&
                    this.taxConfig?.country === "usa";
            }
        },

        taxPercentage: {
            type: Number,
            min: 0,
            max: 20,
            required: function () {
            return this.taxConfig?.enabled === true &&
                    this.taxConfig?.country === "usa";
            }
        },

        label: {
            type: String
        }
    },


    panDetails: {
        panNumber: String,
        name: String,
        dateOfBirth: String,
        address: String
    },
    status: {
        type: String,
        enum: ['draft', 'published', 'archived', 'review', 'rejected'],
        default: 'draft'
    },
    online: {
        type: Boolean,
        default: false
    },
    showToCustomers: {
        type: Boolean,
        default: true,
        index: true
    },
    currentStep: {
        type: Number,
        default: 1
    },
    completedSteps: [{
        step: Number,
        completedAt: Date,
        data: mongoose.Schema.Types.Mixed
    }],
    subdomain: {
        type: String,
        unique: true,
        sparse: true,
        index: true
    },
    gstRegistrationType: {
        type: String,
        enum: ['Unregistered', 'Composition', 'Regular'],
        default: 'Unregistered'
    },
    gstNumber: {
        type: String,
        validate: {
            validator: function(v) {
                // Only validate if GST registration type is Composition or Regular
                if (this.gstRegistrationType === 'Composition' || this.gstRegistrationType === 'Regular') {
                    // GSTIN format: 2 digits state code + 10 digits PAN + 1 digit entity number + 1 digit Z + 1 digit checksum
                    return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(v);
                }
                return true; // No validation for Unregistered
            },
            message: 'Invalid GSTIN format'
        }
    },
}, {
    timestamps: true
});

// Index for subdomain queries
businessSchema.index({ subdomain: 1, status: 1 });


// Pre-save hook to handle subdomain and GST validation
businessSchema.pre('save', function (next) {
    if (
        this.taxConfig?.enabled &&
        this.taxConfig?.country &&
        this.taxConfig.country !== this.country
        ) {
        return next(
            new Error("Business country and taxConfig country must match")
        );
    }

    // If subdomain is null or empty string, set it to undefined to avoid unique constraint issues
    if (this.subdomain === null || this.subdomain === '') {
        this.subdomain = undefined;
    }

    // Validate GST Number requirement based on registration type
    if (this.address?.country === "india" && (this.gstRegistrationType === 'Composition' || this.gstRegistrationType === 'Regular') &&
        (!this.gstNumber || this.gstNumber.trim() === '')) {
        return next(new Error('GST Number is required for Composition and Regular registration types'));
    }

    next();
});


// Check if the model exists before creating it
const Business = mongoose.models.Business || mongoose.model('Business', businessSchema);

module.exports = Business; 