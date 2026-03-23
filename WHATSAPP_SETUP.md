# WhatsApp Business API Setup Guide

## Prerequisites
1. Facebook Business Manager account
2. WhatsApp Business API access
3. Verified phone number for WhatsApp Business

## Configuration Steps

### 1. Get WhatsApp Phone Number ID
- Go to Facebook Business Manager
- Navigate to WhatsApp Business API
- Copy your Phone Number ID (e.g., 789891270877581)

### 2. Get Access Token
- Go to Facebook Developers Console
- Select your app
- Navigate to WhatsApp Business API
- Generate a permanent access token
- Copy the access token

### 3. Environment Variables
Add these to your `.env` file:

```env
# WhatsApp Business API Configuration
WHATSAPP_PHONE_NUMBER_ID=789891270877581
WHATSAPP_ACCESS_TOKEN=your_access_token_here
WHATSAPP_API_VERSION=v22.0
WHATSAPP_DEFAULT_LANGUAGE=en_US
```

### 4. Create WhatsApp Templates
You need to create these templates in WhatsApp Business Manager:

#### Order Confirmation Template
- Template Name: `order_confirmation`
- Language: English (US)
- Category: UTILITY
- Body: 
```
Hello {{1}}! 

Your order #{{2}} has been placed successfully at {{3}}.

Order Type: {{5}}
Total Amount: {{4}}

Thank you for choosing us!
```

#### Order Status Update Template
- Template Name: `order_status_update`
- Language: English (US)
- Category: UTILITY
- Body:
```
Hello {{1}}!

Your order #{{2}} status has been updated.

Restaurant: {{3}}
Previous Status: {{5}}
New Status: {{4}}

Thank you!
```

### 5. Test the Integration
Use the test endpoint to verify your setup:

```bash
curl -X POST http://localhost:5000/api/test/whatsapp \
  -H "Content-Type: application/json" \
  -d '{"phoneNumber": "919876543210", "templateName": "hello_world"}'
```

## API Endpoints

### Send Custom WhatsApp Message
```bash
POST /api/whatsapp/send
Content-Type: application/json

{
  "phoneNumber": "919876543210",
  "templateName": "order_confirmation",
  "templateParams": {
    "customer_name": "John Doe",
    "order_id": "123456",
    "restaurant_name": "My Restaurant",
    "total_amount": "₹500",
    "order_type": "Delivery"
  }
}
```

### Test WhatsApp Connection
```bash
GET /api/whatsapp/test
```

## Error Handling
The service includes comprehensive error handling:
- Invalid phone numbers
- Missing access tokens
- Template not found
- API rate limits
- Network timeouts

## Rate Limits
WhatsApp Business API has rate limits:
- 1000 messages per day (free tier)
- Higher limits available with paid plans

## Security Notes
- Never commit access tokens to version control
- Use environment variables for all sensitive data
- Rotate access tokens regularly
- Monitor API usage and costs
