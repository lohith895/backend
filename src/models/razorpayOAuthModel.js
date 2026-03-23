const mongoose = require('mongoose');

const RazorpayOAuthSchema = new mongoose.Schema(
  {
    //  tenant 
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      index: true,
      unique: true,
      required: true,
    },

    //  Tokens from Razorpay OAuth 
    access_token:       { type: String },            // Bearer for server-side API calls
    refresh_token:      { type: String },            // to refresh access_token
    public_token:       { type: String },            // <-- send to Checkout as `key` in OAuth mode
    razorpay_account_id:{ type: String, index: true }, 

    // Meta
    scope:              { type: String },            
    token_type:         { type: String, default: 'Bearer' },
    expires_at:         { type: Date },              // Date.now() + (expires_in * 1000)

    
    raw:                { type: Object },
  },
  { timestamps: true }
);

// quick check for expiry (<= 60s buffer)
RazorpayOAuthSchema.methods.isExpiringSoon = function (bufferMs = 60_000) {
  if (!this.expires_at) return true;
  return this.expires_at.getTime() - Date.now() <= bufferMs;
};

//  compound index for faster lookups 
RazorpayOAuthSchema.index(
  { businessId: 1, razorpay_account_id: 1 },
  { unique: true, sparse: true }
);

module.exports = mongoose.model('RazorpayOAuth', RazorpayOAuthSchema);
