const sendSMS = require("./sendSMS");
/**
 * Send SMS to customer for order updates
 * @param {Object} order - Order object from database
 * @param {string} status - Order status
 */
async function sendCustomerSMS(order, status) {
  try {
    let customerPhone = null;

    // Priority: customerPhone > customerAddress.phone
    if (order.customerPhone && order.customerPhone !== 0) {
      customerPhone = order.customerPhone;
    } else if (order.customerAddress?.phone) {
      customerPhone = order.customerAddress.phone;
    }

    if (!customerPhone) {
      console.log(`[sendCustomerSMS] ❌ No customer phone for order ${order._id}`);
      return;
    }

    const allowedStatuses = [
      "ORDER_PLACED",
      "ACCEPTED",
      "ORDER_PICKUP_READY",
      "ORDER_DELIVERY_READY",
      "OUT_FOR_DELIVERY",
      "ORDER_DELIVERED",
      "ORDER_PICKED_UP",
      "CANCELLED",
    ];

    if (!allowedStatuses.includes(status)) {
      console.log(`[sendCustomerSMS] ℹ️ Status ignored: ${status}`);
      return;
    }

    const orderId = String(order._id).slice(-6);

    //  DLT TEMPLATE FOR PICKUP READY
    if (status === "ORDER_PICKUP_READY") {
      const messageId = process.env.FAST2SMS_MSG_PICKUPORDER;

      if (!messageId) {
        console.error("[sendCustomerSMS] ❌ FAST2SMS_MSG_PICKUPORDER missing");
        return;
      }

      console.log(
        `[sendCustomerSMS] 🚀 Sending PICKUP READY DLT SMS to ${customerPhone}`
      );

      await sendSMS({
        phone: customerPhone,
        messageId,
        variablesValues: orderId, // {#var#}
      });

      return; //  STOP here (DLT only)
    }

    // ------------------------------
    // NON-DLT / EXISTING SMS FLOW
    // ------------------------------
    let message = null;

    switch (status) {
      case "ORDER_PLACED":
        message = `SHOPATB2B: Your order #${orderId} has been placed successfully.`;
        break;

      case "ACCEPTED":
        message = `SHOPATB2B: Your order #${orderId} has been accepted by ${order.restaurantName || "the store"}.`;
        break;

      case "ORDER_DELIVERY_READY":
        message = `SHOPATB2B: Your order #${orderId} is ready and will be delivered soon.`;
        break;

      case "OUT_FOR_DELIVERY":
        message = `SHOPATB2B: Your order #${orderId} is out for delivery.`;
        break;

      case "ORDER_DELIVERED":
        message = `SHOPATB2B: Order #${orderId} delivered successfully. Thank you for shopping with us!`;
        break;

      case "ORDER_PICKED_UP":
        message = `SHOPATB2B: Order #${orderId} picked up successfully. Thank you!`;
        break;

      case "CANCELLED":
        message = `SHOPATB2B: Your order #${orderId} has been cancelled. Contact support for details.`;
        break;
    }

    if (!message) {
      console.log(`[sendCustomerSMS] ⚠️ No SMS template for ${status}`);
      return;
    }

    console.log(
      `[sendCustomerSMS] 📤 Sending SMS to ${customerPhone} (${status})`
    );

    await sendSMS({
      phone: customerPhone,
      message,
      route: "q",
      language: "english",
    });
  } catch (error) {
    console.error(
      `[sendCustomerSMS] ❌ Error for order ${order?._id}:`,
      error
    );
  }
}

module.exports = sendCustomerSMS;