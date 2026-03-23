const nodemailer = require('nodemailer');

/* =======================================
   Currency Formatter (INR / USD support)
   ======================================= */
const formatCurrency = (amount, currency = "INR") => {
    if (!amount) return "";
    if (currency === "USD") return `$${Number(amount).toFixed(2)}`;
    return `₹${Number(amount).toFixed(2)}`;
};

/* ================================
   Email Transporter (Nodemailer)
   ================================ */
const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST,
    port: Number(process.env.EMAIL_PORT),
    secure: Number(process.env.EMAIL_PORT) === 465,
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASSWORD
    }
});

/* ================================
   SEND EMAIL OTP
   ================================ */
const sendEmailOTP = async (email, otp) => {
    try {
        console.log(" Sending OTP email...");
        await transporter.verify();
        const mailOptions = {
            from: `"Ai1 Shopping" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: "Your OTP for Registration - Ai1 Shopping",
            html: `
                <h2>Your OTP</h2>
                <p>Your OTP is:</p>
                <h1 style="letter-spacing:6px;">${otp}</h1>
                <p>This OTP is valid for 10 minutes.</p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        return { success: true, messageId: info.messageId };
    } catch (error) {
        console.error(" Email OTP failed:", error.message);
        return { success: false, error: error.message };
    }
};

/* ================================
   Render Order Items (Currency)
   ================================ */
const renderOrderItems = (items, currency) =>
    items.map((item) => `
        <li>
            ${item.name || item.menuName} x ${item.quantity} -
            ${formatCurrency(item.totalPrice || item.price * item.quantity, currency)}
        </li>
    `).join("");

/* ================================
   Shipping Address Renderer
   ================================ */
const renderShippingDetails = (order) => {
    if (order.orderType === "pickup") return "";
    const addr = order.customerAddress && typeof order.customerAddress === "object"
        ? order.customerAddress
        : order.shippingDetails;
    if (!addr) return "";
    return `
        <h3>Shipping Details:</h3>
        <p>Name: ${addr.fullName || addr.name}</p>
        <p>Phone: ${addr.phone}</p>
        <p>Address: ${addr.street || addr.address}</p>
        <p>City: ${addr.city}</p>
        <p>State: ${addr.state}</p>
        <p>Pincode: ${addr.pincode}</p>
        <p>Country: ${addr.country || ""}</p>
    `;
};

/* ================================
   SEND ORDER CONFIRMATION EMAIL
   ================================ */
const sendOrderConfirmationEmail = async (email, order) => {
    try {
        const currency = order.currency || "INR";
        const mailOptions = {
            from: process.env.EMAIL_USER,
            to: email,
            subject: "Order Confirmation - Ai1 Shopping",
            html: `
                <h2>Thank you for your order!</h2>
                <p>Dear ${order.customerName || order.customerAddress?.fullName || "Customer"},</p>
                <h3>Order Type:</h3>
                <p>${order.orderType?.toUpperCase()}</p>
                <h3>Order Items:</h3>
                <ul>${renderOrderItems(order.items, currency)}</ul>
                ${renderShippingDetails(order)}
                <h3>Payment Method:</h3>
                <p>${order.paymentMethod}</p>
                <h3>Total Amount:</h3>
                <p>${formatCurrency(order.totalAmount, currency)}</p>
                <p>We will process your order shortly.</p>
                <p>Thank you for choosing our service!</p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        console.log("Email sent successfully:", info.messageId);
    } catch (error) {
        console.error("Error sending email:", error);
        throw error;
    }
};

/* ================================
   SEND STATUS CHANGE EMAIL
   ================================ */
const sendStatusChangeEmail = async (email, order) => {
    try {
        const currency = order.currency || "INR";
        const mailOptions = {
            from: process.env.EMAIL_USER,
            to: email,
            subject: `Order Status Update - ${order.newStatus || order.status}`,
            html: `
                <h2>Order Status Update</h2>
                <p>Dear ${order.customerName || order.customerAddress?.fullName || "Customer"},</p>
                <p>Your order status is updated from <strong>${order.previousStatus}</strong>
                to <strong>${order.newStatus || order.status}</strong>.</p>
                <h3>Order Items:</h3>
                <ul>${renderOrderItems(order.items, currency)}</ul>
                ${renderShippingDetails(order)}
                <h3>Total Amount:</h3>
                <p>${formatCurrency(order.totalAmount, currency)}</p>
                <p>Thank you for choosing our service!</p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        console.log("Status change email sent:", info.messageId);
    } catch (error) {
        console.error("Error sending status change email:", error);
        throw error;
    }
};

/* ================================
   TEST EMAIL CONFIGURATION
   ================================ */
const testEmailConfiguration = async (testEmail) => {
    try {
        const mailOptions = {
            from: `"info" <${process.env.EMAIL_USER}>`,
            to: testEmail,
            subject: "Email Configuration Test - Ai1Shopping",
            html: `
                <h2>Email Configuration Test</h2>
                <p>This is a test email to verify your email configuration.</p>
                <p>Sent at: ${new Date().toLocaleString()}</p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        return { success: true, messageId: info.messageId };
    } catch (error) {
        return { success: false, error: error.message };
    }
};

/* ================================
   RESTAURANT — NEW ORDER EMAIL
   ================================ */
const sendOrderNotificationToRestaurant = async (email, order) => {
    try {
        const currency = order.currency || "INR";
        const mailOptions = {
            from: process.env.EMAIL_USER,
            to: email,
            subject: "New Order Received - Ai1 Shopping",
            html: `
                <h2>New Order Received</h2>
                <h3>Customer Name:</h3>
                <p>${order.customerName}</p>
                <h3>Order Items:</h3>
                <ul>${renderOrderItems(order.items, currency)}</ul>
                ${renderShippingDetails(order)}
                <h3>Total Amount:</h3>
                <p>${formatCurrency(order.totalAmount, currency)}</p>
                <p><strong>Please process this order in your dashboard.</strong></p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        console.log("Restaurant new order email sent:", info.messageId);
    } catch (error) {
        console.error("Error sending restaurant order email:", error);
        throw error;
    }
};

/* ================================
   RESTAURANT — STATUS CHANGE EMAIL
   ================================ */
const sendStatusChangeToRestaurant = async (email, order) => {
    try {
        const currency = order.currency || "INR";
        const mailOptions = {
            from: process.env.EMAIL_USER,
            to: email,
            subject: `Order Status Changed - ${order.newStatus}`,
            html: `
                <h2>Order Status Changed</h2>
                <h3>Customer:</h3>
                <p>${order.customerName}</p>
                <h3>Order ID:</h3>
                <p>${order.orderId}</p>
                <h3>Previous Status:</h3>
                <p>${order.previousStatus}</p>
                <h3>New Status:</h3>
                <p>${order.newStatus}</p>
                <h3>Items:</h3>
                <ul>${renderOrderItems(order.items, currency)}</ul>
                ${renderShippingDetails(order)}
                <h3>Total Amount:</h3>
                <p>${formatCurrency(order.totalAmount, currency)}</p>
                <p><strong>Check dashboard for more details.</strong></p>
            `
        };
        const info = await transporter.sendMail(mailOptions);
        console.log("Restaurant status change email sent:", info.messageId);
    } catch (error) {
        console.error("Error sending restaurant status change email:", error);
        throw error;
    }
};

/* ================================================
   SEND ORDER TRACKING EMAIL (for instore delivery)
   ================================================ */
const sendOrderTrackingEmail = async (email, order, trackingUrl) => {
    try {
        const currency = order.currency || "INR";
        const customerName = order.customerName || "Customer";
        const orderId = String(order._id || order.id || "");
        const shortId = orderId.slice(-6).toUpperCase();
        const fulfilmentMode = order.fulfilmentMode || "normal";

        // Mode-specific alert block
        let modeAlert = "";
        if (fulfilmentMode === "back-order") {
            modeAlert = `
                <div style="background:#fff7ed;border:1.5px solid #fed7aa;border-radius:10px;padding:14px 18px;margin:18px 0;">
                    <p style="margin:0;font-size:14px;color:#92400e;font-weight:600;">
                        📦 Back Order — Some items are out of stock
                    </p>
                    <p style="margin:6px 0 0;font-size:13px;color:#b45309;">
                        Full payment has been collected. Pending items will be dispatched as soon as stock arrives. You'll receive another update then.
                    </p>
                </div>`;
        } else if (fulfilmentMode === "partial-order") {
            modeAlert = `
                <div style="background:#eff6ff;border:1.5px solid #bfdbfe;border-radius:10px;padding:14px 18px;margin:18px 0;">
                    <p style="margin:0;font-size:14px;color:#1e40af;font-weight:600;">
                        ⏳ Partial Order — Some items pending
                    </p>
                    <p style="margin:6px 0 0;font-size:13px;color:#2563eb;">
                        Available items have been billed now. Remaining items will be billed separately when dispatched.
                    </p>
                </div>`;
        }

        // Build items table rows
        const itemRows = (order.items || []).map(item => {
            const isPending = item.fulfilmentStatus === "unfulfilled";
            const price = Number(item.totalPrice || 0);
            const qty = item.quantity || 1;
            const lineAmt = price * qty;
            const statusTag = isPending
                ? `<span style="background:#fee2e2;color:#dc2626;font-size:10px;font-weight:700;padding:2px 7px;border-radius:4px;margin-left:6px;">Pending</span>`
                : `<span style="background:#dcfce7;color:#16a34a;font-size:10px;font-weight:700;padding:2px 7px;border-radius:4px;margin-left:6px;">Ready</span>`;

            return `
                <tr style="border-bottom:1px solid #f3f4f6;">
                    <td style="padding:10px 14px;font-size:13px;color:#374151;">
                        ${item.name || "Item"}${fulfilmentMode !== "normal" ? statusTag : ""}
                    </td>
                    <td style="padding:10px 14px;font-size:13px;color:#374151;text-align:center;">${qty}</td>
                    <td style="padding:10px 14px;font-size:13px;color:#374151;text-align:right;">
                        ${isPending && fulfilmentMode === "partial-order"
                            ? `<span style="color:#9ca3af;">—</span>`
                            : formatCurrency(lineAmt, currency)
                        }
                    </td>
                </tr>`;
        }).join("");

        // Delivery address block
        let addressBlock = "";
        if (order.deliveryAddress && order.orderType === "delivery") {
            const addr = order.deliveryAddress;
            const fullAddr = addr.fullAddress || [addr.street, addr.area, addr.city, addr.pincode].filter(Boolean).join(", ");
            if (fullAddr) {
                addressBlock = `
                    <div style="background:#f0fdf4;border:1.5px solid #86efac;border-radius:10px;padding:14px 18px;margin:18px 0;">
                        <p style="margin:0 0 4px;font-size:12px;font-weight:700;color:#059669;text-transform:uppercase;letter-spacing:0.5px;">
                            📍 Delivery Address
                        </p>
                        <p style="margin:0;font-size:13px;color:#374151;line-height:1.6;">${fullAddr}</p>
                        ${addr.landmark ? `<p style="margin:4px 0 0;font-size:12px;color:#6b7280;">Near: ${addr.landmark}</p>` : ""}
                    </div>`;
            }
        }

        // Payment + order type badges
        const payMethod = (order.paymentMethod || "").replace(/_/g, " ");
        const orderTypeLabel = order.orderType === "delivery" ? "🚚 Delivery" : "🏪 Pickup";

        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background:#f5f5f0;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f0;padding:30px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);max-width:600px;width:100%;">

          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#f97316,#ea580c);padding:28px 32px;">
              <p style="margin:0;font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;">
                🛍️ Order Confirmed!
              </p>
              <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,0.85);">
                Order #${shortId} • ${new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" })}
              </p>
            </td>
          </tr>

          <!-- Greeting -->
          <tr>
            <td style="padding:24px 32px 0;">
              <p style="margin:0;font-size:15px;color:#374151;">
                Hi <strong>${customerName}</strong>, your order has been placed successfully. Use the link below to track it in real time.
              </p>
              ${modeAlert}
            </td>
          </tr>

          <!-- Items Table -->
          <tr>
            <td style="padding:20px 32px 0;">
              <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;">Order Items</p>
              <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #f3f4f6;border-radius:10px;overflow:hidden;">
                <thead>
                  <tr style="background:#fafafa;">
                    <th style="padding:10px 14px;font-size:11px;font-weight:700;color:#9ca3af;text-align:left;text-transform:uppercase;letter-spacing:0.5px;">Item</th>
                    <th style="padding:10px 14px;font-size:11px;font-weight:700;color:#9ca3af;text-align:center;text-transform:uppercase;letter-spacing:0.5px;">Qty</th>
                    <th style="padding:10px 14px;font-size:11px;font-weight:700;color:#9ca3af;text-align:right;text-transform:uppercase;letter-spacing:0.5px;">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  ${itemRows}
                  <tr style="background:#fafafa;border-top:2px solid #f3f4f6;">
                    <td colspan="2" style="padding:12px 14px;font-size:13px;font-weight:700;color:#1f2937;">
                      Total ${fulfilmentMode === "partial-order" ? "(billed now)" : ""}
                    </td>
                    <td style="padding:12px 14px;font-size:15px;font-weight:800;color:#f97316;text-align:right;">
                      ${formatCurrency(order.totalAmount, currency)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </td>
          </tr>

          <!-- Delivery Address (if delivery) -->
          ${addressBlock ? `<tr><td style="padding:0 32px;">${addressBlock}</td></tr>` : ""}

          <!-- Order Meta -->
          <tr>
            <td style="padding:16px 32px 0;">
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <span style="background:#f3f4f6;color:#374151;font-size:11px;font-weight:600;padding:4px 12px;border-radius:20px;">${orderTypeLabel}</span>
                <span style="background:#fff7ed;color:#c2410c;font-size:11px;font-weight:600;padding:4px 12px;border-radius:20px;">💳 ${payMethod}</span>
              </div>
            </td>
          </tr>

          <!-- CTA Button -->
          <tr>
            <td style="padding:28px 32px;">
              <p style="margin:0 0 14px;font-size:14px;color:#374151;font-weight:600;">Track your order anytime:</p>
              <table cellpadding="0" cellspacing="0">
                <tr>
                  <td style="background:linear-gradient(135deg,#f97316,#ea580c);border-radius:10px;">
                    <a href="${trackingUrl}" style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;letter-spacing:0.3px;">
                      📦 Track My Order →
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:12px 0 0;font-size:12px;color:#9ca3af;">
                Or copy this link: <a href="${trackingUrl}" style="color:#f97316;word-break:break-all;">${trackingUrl}</a>
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#fafafa;border-top:1px solid #f3f4f6;padding:20px 32px;text-align:center;">
              <p style="margin:0;font-size:12px;color:#9ca3af;">
                Thank you for shopping with us! If you have any questions, reply to this email.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

        const mailOptions = {
            from: `"Ai1 Shopping" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: `Your Order #${shortId} is Confirmed — Track it here!`,
            html,
        };

        const info = await transporter.sendMail(mailOptions);
        console.log(`[sendOrderTrackingEmail] Sent to ${email}:`, info.messageId);
        return { success: true, messageId: info.messageId };
    } catch (error) {
        console.error("[sendOrderTrackingEmail] Failed:", error.message);
        return { success: false, error: error.message };
    }
};

module.exports = {
    sendEmailOTP,
    sendOrderConfirmationEmail,
    sendStatusChangeEmail,
    testEmailConfiguration,
    sendOrderNotificationToRestaurant,
    sendStatusChangeToRestaurant,
    sendOrderTrackingEmail,   // NEW
};