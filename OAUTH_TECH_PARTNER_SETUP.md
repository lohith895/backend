# Razorpay Technology Partner OAuth Integration

## Overview

This document outlines the Technology Partner OAuth integration for Razorpay, following the official documentation at [Razorpay Docs](https://razorpay.com/docs/partners/technology-partners/onboard-businesses/integrate-oauth/test-integration/).

## Key Requirements for Technology Partner Integration

### 1. App Name and App ID Required

For Technology Partner OAuth integration, Razorpay requires `app_name` and `app_id` to be included in the transaction. These fields:

- **App Name**: The name of your business/vendor (e.g., "divya sai traders")
- **App ID**: A unique identifier for your app/business (typically the business ID)

These fields are **required** for Razorpay to properly route payments to the vendor's account.

### 2. Implementation Details

#### OAuth Authorization Flow

**Step 1: Start OAuth**
- Endpoint: `GET /api/payments/razorpay/connect?businessId={businessId}`
- Fetches business details from database
- Includes `app_name` and `app_id` in OAuth authorization parameters
- Redirects vendor to Razorpay authorization page

**Step 2: OAuth Callback**
- Endpoint: `GET /api/payments/razorpay/callback`
- Receives authorization code from Razorpay
- Exchanges code for access token
- Stores OAuth credentials in database

**Step 3: Create Payment Order**
- Endpoint: `POST /api/payments/order`
- Uses OAuth access token for vendor's connected account
- Includes `app_name` and `app_id` in order creation
- These fields appear in Razorpay transaction dashboard

#### Payment Order Creation (OAuth Mode)

When creating a payment order with OAuth, Razorpay automatically identifies your application from the OAuth access token in the Authorization header. The application name and ID are determined by the OAuth application credentials created in the Partner Dashboard.

```javascript
{
  amount: amount_in_paise,
  currency: "INR",
  receipt: receipt_id,
  notes: {
    app_name: "Business Name from Database",
    app_id: "business_id",
    platform: "b2b-shopatb2b"
  }
}
```

**Important**: Do NOT send `app_name` and `app_id` as top-level parameters. Razorpay identifies the application from:
- OAuth mode: The access token in the Authorization header
- Platform mode: The RAZORPAY_KEY_ID

### 3. Environment Variables Required

For OAuth integration, you need these environment variables:

```env
# OAuth Client Credentials (from Razorpay Technology Partner Dashboard)
RZP_OAUTH_CLIENT_ID=your_client_id
RZP_OAUTH_CLIENT_SECRET=your_client_secret
RZP_OAUTH_REDIRECT_URI=https://yourdomain.com/api/payments/razorpay/callback
RZP_OAUTH_MODE=live  # or "test" for testing

# Platform Credentials (fallback)
RAZORPAY_KEY_ID=your_key_id
RAZORPAY_KEY_SECRET=your_key_secret
```

### 4. Database Models

**RazorpayOAuth Model**
- Stores OAuth credentials per business
- Includes: access_token, refresh_token, public_token, razorpay_account_id
- Automatically refreshes tokens when needed

**Payment Model**
- Stores businessId separately for easy access
- Links payments to businesses for transaction routing
- Includes `checkoutSnapshot` with business details

### 5. Current Implementation

#### Dynamic Business Details

The implementation now:

1. **Fetches business name** from database dynamically
2. **Uses business ID** as app_id
3. **Includes metadata** in all payment requests
4. **Routes payments correctly** to vendor accounts

#### OAuth Authorization

When a vendor clicks "Connect Razorpay":

1. Business details are fetched from database
2. OAuth URL includes `app_name` and `app_id`
3. Vendor authorizes your application
4. Access tokens are stored securely
5. Future payments route to vendor's connected account

#### Payment Creation

When creating a payment order:

1. System detects if vendor has OAuth connected
2. Uses vendor's access token (not platform token)
3. Includes `app_name` and `app_id` in the request
4. Payment is routed to vendor's Razorpay account
5. Transaction shows proper app name and ID in dashboard

### 6. Testing vs Production

#### Production (Live Mode)

- Use live OAuth credentials from Razorpay Dashboard
- Vendor must complete authorization once
- All payments route to vendor's live account
- Set `RZP_OAUTH_MODE=live`

#### Testing

- Can use same production authorization OR
- Create test OAuth credentials in Razorpay Dashboard
- Set `RZP_OAUTH_MODE=test`
- Test payments won't affect real funds

### 7. How to Verify

#### Check OAuth Authorization

```bash
# Check if vendor has authorized
GET /api/payments/razorpay/connect?businessId={businessId}
```

#### Initialize OAuth Token

```bash
# Initialize token for a business
POST /api/payments/oauth/init
{
  "businessId": "your_business_id",
  "useProduction": true  # Use existing production token
}
```

#### Verify Transaction Details

After a payment is created and verified, check the Razorpay dashboard:

- **App Name**: Should show the business name (e.g., "divya sai traders")
- **App ID**: Should show the business ID
- **Account**: Payment should be in vendor's connected account

### 8. Flow Diagram

```
Vendor Requests Payment
        ↓
Check if vendor has OAuth connected
        ↓
    YES → Use vendor's access token
          Include app_name & app_id
          Payment goes to vendor's account
        ↓
    NO  → Use platform credentials
          Payment goes to your account
```

### 9. Testing the Integration

1. **Create Test Application** in Razorpay Dashboard
   - Go to Partner → Applications → Create New
   - Select your app
   - This creates a test OAuth app

2. **Authorize Test Application**
   - Ask vendor to connect
   - They'll see your app name in authorization page
   - After authorization, they're connected

3. **Test Payment Flow**
   - Create a payment with OAuth mode
   - Check Razorpay dashboard for app_name and app_id
   - Verify payment appears in vendor's account

### 10. Production Checklist

- [ ] Complete KYC verification as Technology Partner
- [ ] Generate live OAuth credentials from Razorpay Dashboard
- [ ] Configure environment variables with live credentials
- [ ] Vendor completes OAuth authorization
- [ ] Test payments route to vendor's account
- [ ] App Name and App ID appear correctly in transactions
- [ ] Webhooks configured for payment events

### 11. Troubleshooting

#### App Name/ID Not Showing

The application name and ID shown in Razorpay dashboard are determined by:
1. **OAuth Application**: Created in Razorpay Partner Dashboard → Applications
2. **Application Credentials**: The `client_id` and `client_secret` used for OAuth
3. **Access Token**: The Bearer token sent in the Authorization header

**To fix**:
- Verify you created an application in Razorpay Partner Dashboard
- Check that the correct `RZP_OAUTH_CLIENT_ID` is being used
- Ensure the OAuth access token is being sent in the Authorization header
- The app name/ID cannot be changed per-transaction - it's tied to your Partner application

#### Payments Not Routing to Vendor

- Verify vendor has completed OAuth authorization
- Check that `access_token` and `public_token` exist in database
- Ensure `razorpay_account_id` is set in OAuth record

#### Signature Verification Fails

- OAuth payments use different signature verification
- Check that `RZP_OAUTH_CLIENT_SECRET` is set in environment
- Ensure using correct secret for payment verification

## Summary

The implementation follows Razorpay Technology Partner requirements:

✅ **OAuth Integration**: Vendors can authorize your application  
✅ **App Name & App ID**: Dynamically fetched from database  
✅ **Payment Routing**: Payments go to vendor's connected account  
✅ **Transaction Display**: Shows proper app name and ID in dashboard  
✅ **Production Ready**: Supports both test and live modes  

The vendor needs to **authorize only once** for both test and production environments. The system automatically uses the correct mode based on environment variables.
