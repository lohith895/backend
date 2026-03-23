const axios = require('axios');

// Test WhatsApp API integration
const testWhatsAppAPI = async () => {
  const baseURL = 'http://localhost:5000'; // Change to your server URL
  
  console.log('🧪 Testing WhatsApp API Integration...\n');

  try {
    // Test 1: Check WhatsApp connection
    console.log('1️⃣ Testing WhatsApp connection...');
    const connectionTest = await axios.get(`${baseURL}/api/whatsapp/test`);
    console.log('✅ Connection test result:', connectionTest.data);
    console.log('');

    // Test 2: Send a test message (replace with your phone number)
    console.log('2️⃣ Testing WhatsApp message sending...');
    const testMessage = {
      phoneNumber: '919876543210', // Replace with a real phone number for testing
      templateName: 'hello_world', // This template should exist in your WhatsApp Business Manager
      templateParams: {
        name: 'Test User'
      }
    };

    console.log('📤 Sending test message to:', testMessage.phoneNumber);
    const messageTest = await axios.post(`${baseURL}/api/whatsapp/send`, testMessage);
    console.log('✅ Message test result:', messageTest.data);
    console.log('');

    // Test 3: Test order confirmation template
    console.log('3️⃣ Testing order confirmation template...');
    const orderConfirmation = {
      phoneNumber: '919876543210', // Replace with a real phone number
      templateName: 'order_confirmation',
      templateParams: {
        customer_name: 'John Doe',
        order_id: '123456',
        restaurant_name: 'Test Restaurant',
        total_amount: '₹500',
        order_type: 'Delivery'
      }
    };

    console.log('📤 Sending order confirmation to:', orderConfirmation.phoneNumber);
    const orderTest = await axios.post(`${baseURL}/api/whatsapp/send`, orderConfirmation);
    console.log('✅ Order confirmation test result:', orderTest.data);

  } catch (error) {
    console.error('❌ Test failed:', error.response?.data || error.message);
    
    if (error.response?.status === 401) {
      console.log('\n💡 Tip: Make sure your WHATSAPP_ACCESS_TOKEN is set correctly in your .env file');
    }
    
    if (error.response?.status === 400) {
      console.log('\n💡 Tip: Make sure your WhatsApp templates are created in Facebook Business Manager');
    }
  }
};

// Run the test
if (require.main === module) {
  testWhatsAppAPI();
}

module.exports = testWhatsAppAPI;
