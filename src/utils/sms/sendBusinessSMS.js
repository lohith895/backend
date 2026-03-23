const sendSMS = require("./sendSMS");


async function sendBusinessSMS(order, restaurant, status) {
  console.log("========== sendBusinessSMS ==========");
  console.log("orderId:", order?._id);
  console.log("status:", status);

  try {
    const phone =
      restaurant?.contact?.primaryPhone ||
      restaurant?.contact?.whatsappNumber;

    console.log("restaurant phone:", phone);

    if (!phone) {
      console.error("[sendBusinessSMS] ❌ No phone found");
      return;
    }

    if (status !== "ORDER_PLACED") {
      console.log("[sendBusinessSMS] ℹ️ Status ignored:", status);
      return;
    }

    const orderId = String(order._id).slice(-6);

    console.log("derived orderId (DLT var):", orderId);

    const messageId = process.env.FAST2SMS_MSG_ORDER_PLACED;

    if (!messageId) {
      console.error("[sendBusinessSMS] ❌ Missing DLT Message ID in env");
      return;
    }

    console.log("DLT messageId:", messageId);

    await sendSMS({
      phone,
      messageId,
      variablesValues: orderId
    });

    console.log("[sendBusinessSMS] ✅ DLT SMS attempt completed");

  } catch (err) {
    console.error("[sendBusinessSMS] ❌ ERROR:", err);
  }
}

module.exports = sendBusinessSMS;
