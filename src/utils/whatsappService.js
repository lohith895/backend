const axios = require('axios');

// WhatsApp Business API configuration
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '789891270877581';
const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const WHATSAPP_API_URL = `https://graph.facebook.com/v22.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`;

/**
 * Send WhatsApp message using Facebook Graph API
 * @param {string} phoneNumber - Recipient phone number (with country code, no +)
 * @param {string} templateName - WhatsApp template name
 * @param {Object} templateParams - Template parameters
 * @param {string} languageCode - Language code (default: en_US)
 * @returns {Promise<Object>} - API response
 */
const sendWhatsAppMessage = async (phoneNumber, templateName, templateParams = {}, languageCode = 'en_US') => {
  try {
    if (!WHATSAPP_ACCESS_TOKEN) {
      throw new Error('WhatsApp access token not configured');
    }

    if (!phoneNumber) {
      throw new Error('Phone number is required');
    }

    // Clean phone number (remove +, spaces, dashes)
    const cleanPhoneNumber = phoneNumber.replace(/[\s\-\+]/g, '');
    
    // Ensure phone number has country code
    let formattedPhoneNumber = cleanPhoneNumber;
    if (!cleanPhoneNumber.startsWith('91') && cleanPhoneNumber.length === 10) {
      formattedPhoneNumber = '91' + cleanPhoneNumber; // Add India country code
    }

    const payload = {
      messaging_product: 'whatsapp',
      to: formattedPhoneNumber,
      type: 'template',
      template: {
        name: templateName,
        language: {
          code: languageCode
        }
      }
    };

    // Add template parameters if provided
    if (Object.keys(templateParams).length > 0) {
      payload.template.components = [
        {
          type: 'body',
          parameters: Object.values(templateParams).map(param => ({
            type: 'text',
            text: param
          }))
        }
      ];
    }

    console.log('[WhatsApp Service] Sending message to:', formattedPhoneNumber);
    console.log('[WhatsApp Service] Template:', templateName);
    console.log('[WhatsApp Service] Payload:', JSON.stringify(payload, null, 2));

    const response = await axios.post(WHATSAPP_API_URL, payload, {
      headers: {
        'Authorization': `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      timeout: 10000 // 10 second timeout
    });

    console.log('[WhatsApp Service] Success response:', response.data);
    return {
      success: true,
      messageId: response.data.messages?.[0]?.id,
      data: response.data
    };

  } catch (error) {
    console.error('[WhatsApp Service] Error sending message:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data || error.message
    };
  }
};

/**
 * Send order confirmation WhatsApp notification
 * @param {Object} order - Order object
 * @param {string} phoneNumber - Customer phone number
 * @returns {Promise<Object>} - Send result
 */
const sendOrderConfirmationWhatsApp = async (order, phoneNumber) => {
  try {
    const templateParams = {
      customer_name: order.customerName || 'Customer',
      order_id: order._id.slice(-6), // Last 6 characters of order ID
      restaurant_name: order.restaurantName || 'Restaurant',
      total_amount: `₹${order.totalAmount || 0}`,
      order_type: order.orderType === 'delivery' ? 'Delivery' : 'Pickup'
    };

    return await sendWhatsAppMessage(
      phoneNumber,
      'order_confirmation', // You'll need to create this template in WhatsApp Business Manager
      templateParams,
      'en_US'
    );

  } catch (error) {
    console.error('[WhatsApp Service] Error sending order confirmation:', error);
    return {
      success: false,
      error: error.message
    };
  }
};

/**
 * Send order status update WhatsApp notification
 * @param {Object} order - Order object
 * @param {string} phoneNumber - Customer phone number
 * @param {string} previousStatus - Previous order status
 * @param {string} newStatus - New order status
 * @returns {Promise<Object>} - Send result
 */
const sendOrderStatusUpdateWhatsApp = async (order, phoneNumber, previousStatus, newStatus) => {
  try {
    const statusMessages = {
      'ORDER_PLACED': 'Order Placed',
      'ACCEPTED': 'Order Accepted',
      'ORDER_DELIVERY_READY': 'Order Ready for Delivery',
      'ORDER_DELIVERY_OWNER_READY': 'Order Ready for Owner Delivery',
      'ORDER_PICKUP_READY': 'Order Ready for Pickup',
      'OUT_FOR_DELIVERY': 'Out for Delivery',
      'ORDER_DELIVERED': 'Order Delivered',
      'ORDER_PICKED_UP': 'Order Picked Up',
      'CANCELLED': 'Order Cancelled',
      'REQUEST_PLACED': 'Request Placed',
      'RESPONSETOCUSTOMER': 'Response Sent',
      'REQUEST_ACCEPTED': 'Request Accepted',
      'PARTIALLY_ACCEPTED': 'Partially Accepted'
    };

    const templateParams = {
      customer_name: order.customerName || 'Customer',
      order_id: order._id.slice(-6),
      restaurant_name: order.restaurantName || 'Restaurant',
      new_status: statusMessages[newStatus] || newStatus,
      previous_status: statusMessages[previousStatus] || previousStatus
    };

    return await sendWhatsAppMessage(
      phoneNumber,
      'order_status_update', // You'll need to create this template in WhatsApp Business Manager
      templateParams,
      'en_US'
    );

  } catch (error) {
    console.error('[WhatsApp Service] Error sending status update:', error);
    return {
      success: false,
      error: error.message
    };
  }
};

/**
 * Send custom WhatsApp message with template
 * @param {string} phoneNumber - Customer phone number
 * @param {string} templateName - Template name
 * @param {Object} templateParams - Template parameters
 * @returns {Promise<Object>} - Send result
 */
const sendCustomWhatsAppMessage = async (phoneNumber, templateName, templateParams = {}) => {
  return await sendWhatsAppMessage(phoneNumber, templateName, templateParams);
};

/**
 * Test WhatsApp connection
 * @returns {Promise<Object>} - Test result
 */


const testWhatsAppConnection = async () => {
  try {
    if (!WHATSAPP_ACCESS_TOKEN) {
      return {
        success: false,
        error: 'WhatsApp access token not configured'
      };
    }

    // You can implement a simple test by checking the phone number info
    const testUrl = `https://graph.facebook.com/v22.0/${WHATSAPP_PHONE_NUMBER_ID}`;
    
    const response = await axios.get(testUrl, {
      headers: {
        'Authorization': `Bearer ${WHATSAPP_ACCESS_TOKEN}`
      },
      timeout: 5000
    });

    return {
      success: true,
      data: response.data
    };

  } catch (error) {
    console.error('[WhatsApp Service] Connection test failed:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data || error.message
    };
  }
};

module.exports = {
  sendWhatsAppMessage,
  sendOrderConfirmationWhatsApp,
  sendOrderStatusUpdateWhatsApp,
  sendCustomWhatsAppMessage,
  testWhatsAppConnection
};
