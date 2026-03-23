const axios = require("axios");

/**
 * Send SMS via Fast2SMS DLT Route (GET Request)
 */
async function sendSMS({ phone, messageId, variablesValues }) {
  console.log("========== sendSMS (DLT) ==========");
  console.log("phone:", phone);
  console.log("messageId:", messageId);
  console.log("variablesValues:", variablesValues);

  // Validation
  if (!phone || !messageId || variablesValues === undefined || variablesValues === "") {
    console.error("[sendSMS] ❌ Missing required params");
    return { return: false, error: "Missing required parameters" };
  }

  const formattedPhone = String(phone).replace(/\D/g, "");
  if (formattedPhone.length !== 10) {
    console.error("[sendSMS] ❌ Invalid phone number:", formattedPhone);
    return { return: false, error: "Invalid phone number" };
  }

  const apiKey = process.env.FAST2SMS_API_KEY;
  const senderId = process.env.FAST2SMS_SENDER_ID;

  if (!apiKey || !senderId) {
    console.error("[sendSMS] ❌ Missing API key or Sender ID");
    return { return: false, error: "SMS configuration error" };
  }

  try {
    // Build URL exactly as shown in Fast2SMS dashboard
    const url = "https://www.fast2sms.com/dev/bulkV2";

    const params = {
      authorization: apiKey,
      route: "dlt",
      sender_id: senderId,
      message: String(messageId),
      variables_values: String(variablesValues),
      flash: "0",
      numbers: formattedPhone,
    };

    console.log("[sendSMS] 🚀 Request URL:", url);
    console.log("[sendSMS] 🚀 Params:", {
      ...params,
      authorization: params.authorization.substring(0, 10) + "...",
    });

    const response = await axios.get(url, { params });

    console.log(
      "[sendSMS] ✅ Response:",
      JSON.stringify(response.data, null, 2)
    );

    return response.data;
  } catch (err) {
    console.error("[sendSMS] ❌ ERROR:", err.message);

    if (err.response) {
      console.error("[sendSMS] Response data:", err.response.data);
      console.error("[sendSMS] Response status:", err.response.status);
    }

    return {
      return: false,
      error: err.message,
      details: err.response?.data,
    };
  }
}

module.exports = sendSMS;
