const express = require('express');
const router = express.Router();
const {
  sendWhatsAppMessage,
  sendCustomWhatsAppMessage,
  testWhatsAppConnection
} = require('../utils/whatsappService');

// Test WhatsApp connection
router.get('/test', async (req, res) => {
  try {
    const result = await testWhatsAppConnection();
    res.status(result.success ? 200 : 400).json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Send custom WhatsApp message
router.post('/send', async (req, res) => {
  try {
    const { phoneNumber, templateName, templateParams } = req.body;

    if (!phoneNumber || !templateName) {
      return res.status(400).json({
        success: false,
        error: 'Phone number and template name are required'
      });
    }

    const result = await sendCustomWhatsAppMessage(phoneNumber, templateName, templateParams);
    res.status(result.success ? 200 : 400).json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Send WhatsApp message with template (generic)
router.post('/message', async (req, res) => {
  try {
    const { phoneNumber, templateName, templateParams, languageCode } = req.body;

    if (!phoneNumber || !templateName) {
      return res.status(400).json({
        success: false,
        error: 'Phone number and template name are required'
      });
    }

    const result = await sendWhatsAppMessage(phoneNumber, templateName, templateParams, languageCode);
    res.status(result.success ? 200 : 400).json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

module.exports = router;
