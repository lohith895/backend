const express = require('express');
const router = express.Router();

const mongoose = require("mongoose");
const Payment = require("../models/paymentModel");

const paymentCtrl = require('../controllers/paymentController');
const auth = require('../middleware/authMiddleware');

// Create Razorpay order for Checkout (customer pays on site)
router.post('/order', auth, paymentCtrl.createOrder);

// Verify signature after successful Checkout (client posts ids)
router.post('/verify', auth, paymentCtrl.verify);

// Create a Payment Link (Razorpay-hosted payment page)
router.post('/payment-link', auth, paymentCtrl.createPaymentLink);

// Preview split
router.post("/preview-split", auth, paymentCtrl.previewSplit);

/* ======================= Payment Dashboard APIs ======================= */


router.get("/by-store", auth, async (req, res) => {
  try {
    const explicit = (req.query.storeId || "").trim();
    const inferred =
      req.user?.businessId ||
      req.user?.storeId ||
      req.user?.restaurantId ||
      req.user?.ownerOfStoreId;
    const chosen = explicit || inferred;

    if (!chosen) {
      return res.status(400).json({ error: "no_default_store_for_user" });
    }

    const idsForQuery = [];
    const s = String(chosen).trim();
    if (s) idsForQuery.push(s);
    if (mongoose.Types.ObjectId.isValid(s)) {
      idsForQuery.push(new mongoose.Types.ObjectId(s));
    }

    const items = await Payment.find({ storeIds: { $in: idsForQuery } })
      .select([
        "createdAt",
        "status",
        "paymentMethod",
        "method",
        "amount",
        "currency",
        "receipt",
        "razorpay_order_id",
        "razorpay_payment_id",
        "email",
        "contact",
        "transfers",
        "split_breakdown",
        "notes",
        "checkoutSnapshot",
        "appOrderId",
        "storeIds",
      ])
      .sort({ createdAt: -1 })
      .lean();

    return res.json(items);
  } catch (e) {
    console.error("GET /by-store error:", e);
    return res.status(500).json({ error: "server_error" });
  }
});

/**
 * Fetch all transfers (Route payouts) for settlements table.
 */
router.get("/settlements", auth, async (req, res) => {
  try {
    const storeId = req.query.storeId || req.user?.storeId;
    if (!storeId) {
      return res.status(400).json({ error: "storeId required" });
    }

    const idsForQuery = [];
    const s = String(storeId).trim();
    if (s) idsForQuery.push(s);
    if (mongoose.Types.ObjectId.isValid(s)) {
      idsForQuery.push(new mongoose.Types.ObjectId(s));
    }

    const payments = await Payment.find(
      { storeIds: { $in: idsForQuery }, "transfers.0": { $exists: true } },
      {
        _id: 1,
        razorpay_payment_id: 1,
        amount: 1,
        transfers: 1,
        createdAt: 1,
      }
    )
      .sort({ createdAt: -1 })
      .lean();

    // Flatten transfers for easy front-end table rendering
    const flattened = [];
    for (const p of payments) {
      for (const t of p.transfers || []) {
        flattened.push({
          paymentId: p._id,
          razorpay_payment_id: p.razorpay_payment_id,
          amount: p.amount,
          account: t.account,
          transfer_id: t.transfer_id,
          status: t.status,
          utr: t.notes?.settlement?.utr || null,
          settlement_id: t.notes?.settlement?.id || null,
          settled_at: t.notes?.settlement?.processed_at
            ? new Date(t.notes.settlement.processed_at * 1000)
            : null,
          fees: t.notes?.settlement?.fees || 0,
          tax: t.notes?.settlement?.tax || 0,
          createdAt: p.createdAt,
        });
      }
    }

    return res.json(flattened);
  } catch (err) {
    console.error("GET /settlements error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

/* ============================ Webhook ============================ */


router.post('/webhook', express.raw({ type: 'application/json' }), paymentCtrl.webhook);

// List stored transactions
router.get('/transactions', auth, paymentCtrl.listTransactions);

// List payments directly from Razorpay using OAuth token
router.get('/razorpay', auth, paymentCtrl.listRazorpayPayments);

/* ------------------------------ OAuth (Step-2) ---------------------------- */

// 1) Start OAuth: send sub-merchant (store owner) to Razorpay consent page
//    Expect a query ?businessId=<yourBusinessId>
router.get('/razorpay/connect', auth, paymentCtrl.startOAuth);

// 2) OAuth callback: Razorpay redirects browser here with ?code=...&state=...
//    No auth — user returns from Razorpay.
router.get('/razorpay/callback', paymentCtrl.oauthCallback);

// 3) Initialize hardcoded OAuth token for testing
router.post('/oauth/init', auth, paymentCtrl.initOAuthToken);

/* ------------------------------ Invoice Routes ---------------------------- */

// Generate invoice from payment/order
router.post('/invoice/generate', auth, paymentCtrl.generateInvoice);

// Get invoice details
router.get('/invoice/:invoiceId', auth, paymentCtrl.getInvoice);

// Get invoice by orderId
router.get('/invoice/order/:orderId', auth, paymentCtrl.getInvoiceByOrderId);

// Download invoice PDF
router.get('/invoice/:invoiceId/download', auth, paymentCtrl.downloadInvoice);

// View invoice PDF in browser
router.get('/invoice/:invoiceId/view', auth, paymentCtrl.viewInvoice);

// Get Razorpay invoice details
router.get('/invoice/razorpay/:razorpayInvoiceId', auth, paymentCtrl.getRazorpayInvoice);

// List invoices with filters
router.get('/invoices', auth, paymentCtrl.listInvoices);

module.exports = router;
