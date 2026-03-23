const sendSMS = require("./sendSMS");

async function sendLoginOTP(phone, otp) {
  const cleanPhone = String(phone).replace(/\D/g, "").slice(-10);

  console.log("[sendLoginOTP] Sending to:", cleanPhone);

  return await sendSMS({
    phone: cleanPhone,          // 🔥 ONLY 10 DIGITS
    messageId: process.env.FAST2SMS_MSG_LOGIN_OTP,
    variablesValues: String(otp)
  });
}

module.exports = sendLoginOTP;
