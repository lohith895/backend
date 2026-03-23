const mongoose = require('mongoose');

const invoiceSchema = new mongoose.Schema(
  {
    invoiceNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      required: false, // Optional for COD orders that don't have payment records
      index: true,
    },
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    
    // Invoice details
    invoiceDate: {
      type: Date,
      required: true,
      default: Date.now,
    },
    dueDate: {
      type: Date,
    },
    
    // Business (Seller) details
    sellerDetails: {
      name: String,
      address: {
        streetAddress: String,
        city: String,
        state: String,
        country: String,
        pinCode: String,
      },
      contact: {
        phone: String,
        email: String,
      },
      gstNumber: String,
      gstRegistrationType: String,
      panNumber: String,
    },
    
    // Customer (Buyer) details
    buyerDetails: {
      name: String,
      phone: String,
      email: String,
      address: {
        streetAddress: String,
        city: String,
        state: String,
        country: String,
        pinCode: String,
      },
    },
    
    // Order items
    items: [
      {
        name: String,
        quantity: Number,
        unitPrice: Number,
        totalPrice: Number,
        foodType: String,
        lineKind: String,
      },
    ],
    
    // Financial summary
    subtotalAmount: {
      type: Number,
      required: true,
    },
    deliveryCharge: {
      type: Number,
      default: 0,
    },
    gstAmount: {
      type: Number,
      default: 0,
    },
    gstPercentage: {
      type: Number,
      default: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
    },
    
    // Payment information
    paymentMethod: String,
    paymentStatus: String,
    razorpayPaymentId: String,
    razorpayOrderId: String,
    
    // Razorpay Invoice (if generated via Razorpay API)
    razorpayInvoiceId: String,
    razorpayInvoiceUrl: String,
    
    // Invoice status
    status: {
      type: String,
      enum: ['draft', 'issued', 'paid', 'cancelled'],
      default: 'issued',
    },
    
    // PDF storage (optional - can store S3 URL or base64)
    pdfUrl: String,
    pdfBase64: String,
    
    // Additional notes
    notes: String,
  },
  { timestamps: true }
);

// Generate invoice number before saving
invoiceSchema.pre('save', async function (next) {
  if (!this.invoiceNumber) {
    const count = await mongoose.model('Invoice').countDocuments();
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const sequence = String(count + 1).padStart(6, '0');
    this.invoiceNumber = `INV-${year}${month}${day}-${sequence}`;
  }
  next();
});

module.exports = mongoose.model('Invoice', invoiceSchema);

