const crypto = require('crypto');
const mongoose = require('mongoose');
const {
  Types: { ObjectId },
} = mongoose;

const Razorpay = require('razorpay');
const Payment = require('../models/paymentModel');
const Order = require('../models/orderModel');
const RazorpayOAuth = require('../models/razorpayOAuthModel');
const LinkedAccount = require('../models/razorpayLinkedAccountModel');

const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

/* --------------------------------- Razorpay lazy init --------------------------------- */
let _rzp = null;
function getRazorpay() {
  const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
  if (_rzp) return _rzp;
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    const e = new Error('RAZORPAY_KEYS_MISSING');
    e.code = 'RAZORPAY_KEYS_MISSING';
    throw e;
  }
  _rzp = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
  return _rzp;
}

/* --------------------------- OAuth: state store (no session) --------------------------- */
const STATE_STORE = new Map();
const STATE_TTL_MS = 15 * 60 * 1000;
function putState(businessId) {
  const state = crypto.randomBytes(16).toString('hex');
  STATE_STORE.set(state, { businessId, exp: Date.now() + STATE_TTL_MS });
  return state;
}
function takeState(state) {
  const entry = STATE_STORE.get(state);
  if (!entry) return null;
  STATE_STORE.delete(state);
  if (entry.exp < Date.now()) return null;
  return entry.businessId;
}

/* ------------------------------------- Helpers ---------------------------------------- */
const toNum = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const toPaise = (rupees) => Math.round(toNum(rupees, 0) * 100);
const fromPaise = (paise) => Math.round(toNum(paise, 0)) / 100;

function derivePaymentMethod(orderType) {
  if (orderType === 'pickup' || orderType === 'dineOut') return 'PICKUP_ONLINE';
  return 'DELIVERY_ONLINE';
}
function coercePaymentMethod(val, fallbackOrderType) {
  const allowed = ['PICKUP_COD', 'PICKUP_ONLINE', 'DELIVERY_COD', 'DELIVERY_ONLINE'];
  if (allowed.includes(val)) return val;
  return derivePaymentMethod(fallbackOrderType);
}

/* ----------------------------- Snapshot → Order mapping ------------------------------- */
function mapSnapshotItem(it = {}) {
  const qty = toNum(it.quantity, 1);
  const lineKind = it.lineKind === 'offer' ? 'offer' : 'standard';
  const unitPrice = it.unitPrice != null ? toNum(it.unitPrice, NaN) : undefined;
  const offerPrice = it.offerPrice != null ? toNum(it.offerPrice, NaN) : undefined;
  const totalPrice = toNum(it.totalPrice, 0);
  const isLoose =
    it?.meta?.loose === true ||
    ['kg', 'g', 'ltr', 'ml', 'meter', 'm'].includes(String(it?.meta?.unit || '').toLowerCase());

  let lineTotal;
  if (lineKind === 'offer') {
    const price = Number.isFinite(offerPrice) ? offerPrice : totalPrice;
    lineTotal = Math.max(0, Number.isFinite(price) ? price : 0);
  } else {
    const unit = Number.isFinite(unitPrice) ? unitPrice : totalPrice;
    const q = isLoose ? qty : Math.max(1, Math.floor(qty));
    lineTotal = Math.max(0, (Number.isFinite(unit) ? unit : 0) * q);
  }

  return {
    itemId: it.itemId || it._id,
    name: it.name,
    quantity: qty,
    totalPrice,
    photos: Array.isArray(it.photos) ? it.photos : [],
    foodType: it.foodType || (it.isVeg ? 'veg' : 'non-veg') || 'veg',
    lineKind,
    unitPrice: Number.isFinite(unitPrice) ? unitPrice : undefined,
    offerType: it.offerType ?? null,
    offerPrice: Number.isFinite(offerPrice) ? offerPrice : undefined,
    packQty: it.packQty != null ? toNum(it.packQty, NaN) : undefined,
    lineTotal,
    meta: it.meta || {},
  };
}

function mapSnapshotToOrderDoc(snapshot = {}, payment = {}) {
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];

  const subtotalAmount = toNum(
    snapshot.subtotalAmount,
    toNum(
      snapshot?.calculatedCharges?.subtotalAmount,
      items.reduce((sum, x) => sum + toNum(mapSnapshotItem(x).lineTotal, 0), 0)
    )
  );
  const deliveryCharge = toNum(
    snapshot.deliveryCharge,
    toNum(snapshot?.calculatedCharges?.deliveryCharge, 0)
  );
  const gstAmount = toNum(snapshot.gstAmount, toNum(snapshot?.calculatedCharges?.gstAmount, 0));
  const gstPercentage = toNum(
    snapshot.gstPercentage,
    toNum(snapshot?.calculatedCharges?.gstPercentage, 5)
  );
  const totalAmount = toNum(
    snapshot.totalAmount,
    toNum(snapshot?.calculatedCharges?.totalAmount, subtotalAmount + deliveryCharge + gstAmount)
  );

  const restaurantId =
    snapshot.restaurantId && typeof snapshot.restaurantId === 'object'
      ? snapshot.restaurantId._id
      : snapshot.restaurantId;

  const orderType = ['pickup', 'delivery', 'dineOut'].includes(snapshot.orderType)
    ? snapshot.orderType
    : 'delivery';

  const paymentMethod = coercePaymentMethod(snapshot.paymentMethod, orderType);
  const mappedItems = items.map(mapSnapshotItem);
  const customerAddress = snapshot.addressId || snapshot.customerAddress || undefined;

  const storeId =
    snapshot.storeId ||
    restaurantId ||
    (Array.isArray(payment.storeIds) && payment.storeIds.length ? payment.storeIds[0] : undefined);

  return {
    user: snapshot.user || snapshot.userId || payment.userId,
    customerName: snapshot.customerName || 'Customer',
    customerPhone: toNum(snapshot.customerPhone, 0),
    items: mappedItems,
    customerAddress,
    subtotalAmount,
    deliveryCharge,
    gstAmount,
    gstPercentage,
    totalAmount,
    paymentMethod,
    paymentStatus: 'COMPLETED',
    status: 'ORDER_PLACED',
    restaurantId,
    storeId,
    restaurantName: snapshot.restaurantName,
    orderType,
    deliveryTime: Math.max(0, toNum(snapshot.deliveryTime, 0)),
  };
}

/* ----------------------------- Route (split) helpers ---------------------------------- */

// Normalize store ids (string/ObjectId) and de-duplicate
function normalizeStoreIds(input = []) {
  const out = [];
  const seen = new Set();
  for (const v of input) {
    if (v == null) continue;
    const s = String(v).trim().replace(/^ObjectId\(|\)$/g, '').replace(/^"|"$/g, '');
    let key = s;
    try {
      key = new ObjectId(s).toString();
    } catch (_) {}
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

// Build an $in array that matches BOTH string & ObjectId forms of the same id
function expandIdsForQuery(ids = []) {
  const out = new Set();
  for (const raw of ids) {
    if (raw == null) continue;
    const s = String(raw).trim().replace(/^ObjectId\(|\)$/g, '').replace(/^"|"$/g, '');
    out.add(s); // string form
    if (ObjectId.isValid(s)) out.add(new ObjectId(s)); // ObjectId form
  }
  return Array.from(out);
}

// small numeric helpers
const num0 = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const pct01 = (v, d = 90) => {
  const n = num0(v, d);
  return Math.min(Math.max(n, 0), 100);
};

// Even allocation, last store gets remainder
function allocateBaseShares(totalPaise, storeIds = []) {
  const n = Math.max(1, storeIds.length);
  const base = Math.floor(Number(totalPaise) / n);
  const out = new Map();
  let used = 0;
  storeIds.forEach((sid, idx) => {
    let alloc = base;
    if (idx === n - 1) alloc = Number(totalPaise) - used;
    used += alloc;
    out.set(String(sid), Math.max(0, alloc));
  });
  return out; // Map<storeId, paise>
}

/* -------------------- Detailed split breakdown builder -------------------- */

function buildSplitBreakdown({ storeIds = [], links = [], baseShares, totalPaise }) {
  const linkByStore = new Map();
  for (const la of links) {
    const key = la?.storeId?.toString?.() || String(la.storeId);
    linkByStore.set(key, la);
  }

  const rows = [];
  let sumStorePaise = 0;

  for (const sid of storeIds) {
    const link =
      linkByStore.get(sid) ||
      linkByStore.get(String(sid)) ||
      (ObjectId.isValid(sid) ? linkByStore.get(new ObjectId(sid).toString()) : null);

    const allocated = baseShares.get(sid) ?? 0;
    const ratio = Math.min(Math.max(Number(link?.splitRatio ?? 90), 0), 100);
    const fixedDeductionPaise = Math.max(0, Math.round(Number(link?.fixedDeduction || 0) * 100));
    const net = Math.max(0, allocated - fixedDeductionPaise);
    const storeAmount = Math.floor(net * (ratio / 100));

    rows.push({
      storeId: sid,
      baseAllocatedPaise: allocated,
      fixedDeductionPaise,
      ratio,
      storeAmountPaise: storeAmount,
      linkedAccountId: link?.account_id || null,
    });

    sumStorePaise += storeAmount;
  }

  return {
    rows,
    totals: {
      inputAmountPaise: totalPaise,
      sumStorePaise,
      platformSharePaise: Math.max(0, Number(totalPaise) - sumStorePaise),
    },
  };
}

/* -------------------- Transfers calculator (returns array) -------------------- */
async function computeTransfersVariableSplit({ storeIds = [], amount, currency = 'INR', appOrderId }) {
  const normalized = normalizeStoreIds(storeIds);
  if (normalized.length === 0) return [];

  const totalPaise = Number(amount);
  if (!Number.isFinite(totalPaise) || totalPaise <= 0) return [];

  const baseShares = allocateBaseShares(totalPaise, normalized);
  const idsForQuery = expandIdsForQuery(normalized);
  const filter = { storeId: { $in: idsForQuery }, account_id: { $exists: true, $ne: null } };
  const links = await LinkedAccount.find(filter).lean();

  const transfers = [];
  for (const sid of normalized) {
    const link =
      links.find(
        (la) =>
          (la.storeId?.toString?.() || String(la.storeId)) === sid ||
          (ObjectId.isValid(sid) &&
            (la.storeId?.toString?.() || String(la.storeId)) === new ObjectId(sid).toString())
      ) || null;

    if (!link?.account_id) continue;

    const allocated = baseShares.get(sid) ?? 0;
    const ratio = pct01(link.splitRatio, 90);
    const fixedDeductionPaise = Math.max(0, Math.round(num0(link.fixedDeduction, 0) * 100));
    const net = Math.max(0, allocated - fixedDeductionPaise);
    const storeAmount = Math.floor(net * (ratio / 100));

    transfers.push({
      account: link.account_id,
      amount: storeAmount,
      currency,
      notes: {
        type: 'store_share',
        storeId: sid,
        ratio: `${ratio}%`,
        fixedDeduction: num0(link.fixedDeduction, 0),
        allocatedBaseRupees: fromPaise(allocated),
        appOrderId: String(appOrderId || ''),
      },
    });
  }
  return transfers;
}

/* ----------------------------- PREVIEW SPLIT ENDPOINT ----------------------------- */
// POST /api/payments/preview-split  { amount: <paise>, storeIds: [ ... ] }
exports.previewSplit = async (req, res) => {
  try {
    const { amount, storeIds = [] } = req.body || {};
    const paise = Math.round(Number(amount || 0));
    if (!paise || paise < 100) return res.status(400).json({ error: 'amount (paise) must be >= 100' });
    if (!Array.isArray(storeIds) || storeIds.length === 0)
      return res.status(400).json({ error: 'storeIds required' });

    const normalized = normalizeStoreIds(storeIds);
    const totalPaise = paise;
    const baseShares = allocateBaseShares(totalPaise, normalized);
    const idsForQuery = expandIdsForQuery(normalized);
    const filter = { storeId: { $in: idsForQuery }, account_id: { $exists: true, $ne: null } };
    const links = await LinkedAccount.find(filter).lean();

    const breakdown = buildSplitBreakdown({ storeIds: normalized, links, baseShares, totalPaise });
    const transfers = breakdown.rows
      .map((row) => {
        const link =
          links.find(
            (la) =>
              (la.storeId?.toString?.() || String(la.storeId)) === row.storeId ||
              (ObjectId.isValid(row.storeId) &&
                (la.storeId?.toString?.() || String(la.storeId)) ===
                  new ObjectId(row.storeId).toString())
          ) || null;
        if (!link?.account_id) return null;
        return {
          account: link.account_id,
          amount: row.storeAmountPaise,
          currency: 'INR',
          notes: {
            storeId: row.storeId,
            ratio: `${row.ratio}%`,
            fixedDeduction: Number(link.fixedDeduction || 0),
            allocatedBaseRupees: fromPaise(row.baseAllocatedPaise),
          },
        };
      })
      .filter(Boolean);

    return res.json({ ok: true, breakdown, transfers, linksFound: links.length });
  } catch (e) {
    console.error('previewSplit error:', e);
    return res.status(500).json({ error: 'server_error' });
  }
};

/* --------------------------- ensureTransfersAfterCapture --------------------------- */
async function ensureTransfersAfterCapture(paymentDoc) {
  try {
    if (Array.isArray(paymentDoc.transfers) && paymentDoc.transfers.length > 0) return;

    let storeIds = Array.isArray(paymentDoc.storeIds) ? paymentDoc.storeIds.slice() : [];
    if ((!storeIds || storeIds.length === 0) && paymentDoc.appOrderId) {
      const ord = await Order.findById(paymentDoc.appOrderId).select('storeId').lean();
      if (ord?.storeId) storeIds = [String(ord.storeId)];
    }

    const transfers = await computeTransfersVariableSplit({
      storeIds,
      amount: paymentDoc.amount,
      currency: paymentDoc.currency || 'INR',
      appOrderId: paymentDoc.appOrderId,
    });
    if (!transfers.length) return;

    const auth = Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
    ).toString('base64');

    const resp = await fetch(
      `https://api.razorpay.com/v1/payments/${paymentDoc.razorpay_payment_id}/transfers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({ transfers }),
      }
    );

    if (!resp.ok) {
      const txt = await resp.text();
      console.error('[Route] transfer creation failed:', txt);
      return;
    }

    const data = await resp.json();
    const items = data.items || data;

    paymentDoc.transfers = (items || []).map((tr) => ({
      account: tr.account,
      amount: tr.amount,
      currency: tr.currency,
      notes: tr.notes || {},
      on_hold: tr.on_hold || false,
      on_hold_until: tr.on_hold_until || null,
      transfer_id: tr.id,
      status: tr.status,
    }));
    await paymentDoc.save();
  } catch (e) {
    console.error('[Route] ensureTransfersAfterCapture error:', e);
  }
}

/* ----------------------------------- Controllers -------------------------------------- */

// POST /api/payments/order
exports.createOrder = async (req, res) => {
  try {
    const rzp = getRazorpay();

    const {
      amount,
      currency = 'INR',
      receipt,
      notes = {},
      transfers = [], // optional pre-provided transfers
      checkoutSnapshot = {},
      userId,
      storeIds = [], // can pass storeId(s) explicitly
      paymentMethod: clientPaymentMethod,
      attachRouteSplit = true, // pre-attach variable split
    } = req.body || {};

    // infer storeId from snapshot or notes when not provided
    const snapshotStoreId =
      checkoutSnapshot.storeId ||
      (checkoutSnapshot.restaurantId && typeof checkoutSnapshot.restaurantId === 'object'
        ? checkoutSnapshot.restaurantId._id
        : checkoutSnapshot.restaurantId) ||
      (notes && notes.storeId);

    const paise = toPaise(amount);
    if (!paise || paise < 100) {
      return res.status(400).json({ error: 'Amount must be in paise and >= 100' });
    }

    let finalTransfers = Array.isArray(transfers) ? transfers : [];
    let route_reason = 'none';
    let split_breakdown = null;

    const inferredStoreIds = (() => {
      const arr = Array.isArray(storeIds) ? storeIds : storeIds ? [storeIds] : [];
      if (arr.length) return arr.map(String);
      return snapshotStoreId ? [String(snapshotStoreId)] : [];
    })();

    // If client didn't pass transfers, compute from LinkedAccount config
    if (attachRouteSplit && finalTransfers.length === 0 && inferredStoreIds.length > 0) {
      const normalized = normalizeStoreIds(inferredStoreIds);
      const totalPaise = paise;
      const baseShares = allocateBaseShares(totalPaise, normalized);
      const idsForQuery = expandIdsForQuery(normalized);
      const filter = { storeId: { $in: idsForQuery }, account_id: { $exists: true, $ne: null } };
      const links = await LinkedAccount.find(filter).lean();

      split_breakdown = buildSplitBreakdown({
        storeIds: normalized,
        links,
        baseShares,
        totalPaise,
      });

      // Build transfers from breakdown + links
      finalTransfers = split_breakdown.rows
        .map((row) => {
          const link =
            links.find(
              (la) =>
                (la.storeId?.toString?.() || String(la.storeId)) === row.storeId ||
                (ObjectId.isValid(row.storeId) &&
                  (la.storeId?.toString?.() || String(la.storeId)) ===
                    new ObjectId(row.storeId).toString())
            ) || null;
          if (!link?.account_id) return null;
          return {
            account: link.account_id,
            amount: row.storeAmountPaise,
            currency,
            notes: {
              type: 'store_share',
              storeId: row.storeId,
              ratio: `${row.ratio}%`,
              fixedDeduction: Number(link.fixedDeduction || 0),
              allocatedBaseRupees: fromPaise(row.baseAllocatedPaise),
            },
          };
        })
        .filter(Boolean);

      route_reason = finalTransfers.length ? 'matched_linked_accounts' : 'no_linked_accounts_found';
    } else if (!attachRouteSplit) {
      route_reason = 'attachRouteSplit_disabled';
    } else if (finalTransfers.length > 0) {
      route_reason = 'transfers_provided_by_client';
    } else if (inferredStoreIds.length === 0) {
      route_reason = 'no_store_id_in_request';
    }

    const order = await rzp.orders.create({
      amount: paise,
      currency,
      receipt,
      notes,
      ...(finalTransfers.length ? { transfers: finalTransfers } : {}),
    });

    const orderType = checkoutSnapshot?.orderType;
    const derivedBusinessMethod = coercePaymentMethod(
      clientPaymentMethod || checkoutSnapshot?.paymentMethod,
      orderType
    );

    const paymentDoc = await Payment.create({
      userId: userId || req.user?._id || null,
      storeIds: inferredStoreIds,
      amount: order.amount,
      currency: order.currency,
      receipt: order.receipt || order.id,
      razorpay_order_id: order.id,
      status: 'created',
      transfers: finalTransfers, // audit
      checkoutSnapshot,
      notes,
      paymentMethod: derivedBusinessMethod,
      split_breakdown: split_breakdown,
    });

    return res.json({
      key: process.env.RAZORPAY_KEY_ID,
      order,
      paymentId: paymentDoc._id,
      route_mode: finalTransfers.length ? 'pre-attached_variable_store' : 'none',
      route_reason,
      split_breakdown,
    });
  } catch (err) {
    if (err.code === 'RAZORPAY_KEYS_MISSING') {
      return res
        .status(503)
        .json({ onlinePayments: false, reason: 'Razorpay keys not configured' });
    }
    console.error('createOrder error:', err);
    return res.status(500).json({ error: 'Failed to create Razorpay order' });
  }
};

// POST /api/payments/payment-link
exports.createPaymentLink = async (req, res) => {
  try {
    const rzp = getRazorpay();

    const {
      amount,
      customer = {},
      description = 'Order Payment',
      notes = {},
      checkoutSnapshot = {},
      userId,
      storeIds = [],
      paymentMethod: clientPaymentMethod,
    } = req.body || {};

    const snapshotStoreId =
      checkoutSnapshot.storeId ||
      (checkoutSnapshot.restaurantId && typeof checkoutSnapshot.restaurantId === 'object'
        ? checkoutSnapshot.restaurantId._id
        : checkoutSnapshot.restaurantId) ||
      (notes && notes.storeId);

    const paise = toPaise(amount);
    if (!paise || paise < 100) {
      return res.status(400).json({ error: 'Amount must be in paise and >= 100' });
    }
    if (!customer?.contact && !customer?.email) {
      return res
        .status(400)
        .json({ error: 'Provide customer.contact (phone) or email for notifications' });
    }

    const pl = await rzp.paymentLink.create({
      amount: paise,
      currency: 'INR',
      description,
      customer,
      notify: { sms: !!customer?.contact, email: !!customer?.email },
      reminder_enable: true,
      notes,
    });

    const orderType = checkoutSnapshot?.orderType;
    const derivedBusinessMethod = coercePaymentMethod(
      clientPaymentMethod || checkoutSnapshot?.paymentMethod,
      orderType
    );

    await Payment.create({
      userId: userId || req.user?._id || null,
      storeIds: (() => {
        const arr = Array.isArray(storeIds) ? storeIds : storeIds ? [storeIds] : [];
        if (arr.length) return arr.map(String);
        return snapshotStoreId ? [String(snapshotStoreId)] : [];
      })(),
      amount: pl.amount,
      currency: 'INR',
      receipt: pl.id,
      status: 'created',
      paymentLinkId: pl.id,
      paymentLinkStatus: pl.status,
      checkoutSnapshot,
      notes,
      paymentMethod: derivedBusinessMethod,
    });

    return res.json({ id: pl.id, short_url: pl.short_url, status: pl.status });
  } catch (err) {
    if (err.code === 'RAZORPAY_KEYS_MISSING') {
      return res
        .status(503)
        .json({ onlinePayments: false, reason: 'Razorpay keys not configured' });
    }
    console.error('payment-link error:', err);
    return res.status(500).json({ error: 'Failed to create payment link' });
  }
};

// POST /api/payments/verify
exports.verify = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ verified: false, error: 'missing_fields' });
    }

    const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
    if (!KEY_SECRET) {
      return res.status(500).json({ verified: false, error: 'missing_key_secret' });
    }

    const expected = crypto
      .createHmac('sha256', KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const verified = expected === razorpay_signature;
    if (!verified) {
      return res.status(200).json({ verified: false });
    }

    const payment = await Payment.findOneAndUpdate(
      { razorpay_order_id },
      {
        $set: {
          status: 'paid',
          razorpay_payment_id,
          razorpay_signature,
          ...(req.user?._id ? { userId: req.user._id } : {}),
        },
      },
      { new: true }
    );

    if (!payment) {
      return res.status(404).json({ verified: false, error: 'payment_not_found' });
    }

    const businessPaymentMethod = coercePaymentMethod(
      payment.paymentMethod,
      payment?.checkoutSnapshot?.orderType
    );

    const targetOrderId =
      payment?.notes?.platformOrderId || payment?.checkoutSnapshot?.existingOrderId || null;

    if (targetOrderId) {
      const updated = await Order.findByIdAndUpdate(
        targetOrderId,
        { $set: { paymentStatus: 'COMPLETED', paymentMethod: businessPaymentMethod } },
        { new: true }
      );

      if (!updated) {
        return res.status(404).json({ verified: true, error: 'target_order_not_found' });
      }

      if (!payment.appOrderId || String(payment.appOrderId) !== String(targetOrderId)) {
        payment.appOrderId = targetOrderId;
        await payment.save();
      }

      if (payment?.razorpay_payment_id) {
        await ensureTransfersAfterCapture(payment);
      }

      const io = req.app?.get?.('io');
      if (io) io.emit('orderStatusUpdate', updated);

      return res.status(200).json({ verified: true, appOrderId: targetOrderId });
    }

    // Create app order from snapshot if not already linked
    let appOrderId = payment.appOrderId;
    if (!appOrderId) {
      const orderDoc = await Order.create(mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment));
      payment.appOrderId = orderDoc._id;
      await payment.save();
      appOrderId = orderDoc._id;

      if (payment?.razorpay_payment_id) {
        await ensureTransfersAfterCapture(payment);
      }

      const io = req.app?.get?.('io');
      if (io) io.emit('newOrder', orderDoc);
    }

    return res.status(200).json({ verified: true, appOrderId });
  } catch (err) {
    console.error('verify error:', err);
    return res.status(500).json({ verified: false, error: 'server_error' });
  }
};

/* ----------------------------- WEBHOOK: payments, transfers, settlements ----------------------------- */

exports.webhook = async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const raw = req.body instanceof Buffer ? req.body.toString() : JSON.stringify(req.body);

    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('Missing RAZORPAY_WEBHOOK_SECRET');
      return res.status(500).send('Webhook secret missing');
    }

    const expected = crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex');
    if (expected !== signature) {
      return res.status(400).send('Invalid signature');
    }

    const evt = JSON.parse(raw);
    const event = evt.event;
    

    // ---- Success via capture or order paid ----
    if (event === 'payment.captured' || event === 'order.paid') {
      const pay = evt?.payload?.payment?.entity;
      const orderId = pay?.order_id || evt?.payload?.order?.entity?.id;

      if (orderId) {
        const payment = await Payment.findOneAndUpdate(
          { razorpay_order_id: orderId },
          {
            $set: {
              status: 'paid',
              ...(pay && {
                razorpay_payment_id: pay.id,
                method: pay.method,
                email: pay.email,
                contact: pay.contact,
                vpa: pay.vpa,
                card: pay.card
                  ? {
                      network: pay.card.network,
                      last4: pay.card.last4,
                      type: pay.card.type,
                      issuer: pay.card.issuer,
                    }
                  : undefined,
              }),
            },
          },
          { new: true }
        );

        if (payment) {
          const businessPaymentMethod = coercePaymentMethod(
            payment.paymentMethod,
            payment?.checkoutSnapshot?.orderType
          );

          const targetOrderId =
            payment?.notes?.platformOrderId || payment?.checkoutSnapshot?.existingOrderId || null;

          if (targetOrderId) {
            const updated = await Order.findByIdAndUpdate(
              targetOrderId,
              { $set: { paymentStatus: 'COMPLETED', paymentMethod: businessPaymentMethod } },
              { new: true }
            );

            if (updated) {
              if (!payment.appOrderId || String(payment.appOrderId) !== String(targetOrderId)) {
                payment.appOrderId = targetOrderId;
                await payment.save();
              }

              if (payment?.razorpay_payment_id) {
                await ensureTransfersAfterCapture(payment);
              }

              const io = req.app?.get?.('io');
              if (io) io.emit('orderStatusUpdate', updated);
            }
          } else if (!payment.appOrderId) {
            const orderDoc = await Order.create(
              mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment)
            );
            payment.appOrderId = orderDoc._id;
            await payment.save();

            if (payment?.razorpay_payment_id) {
              await ensureTransfersAfterCapture(payment);
            }

            const io = req.app?.get?.('io');
            if (io) io.emit('newOrder', orderDoc);
          }
        }
      }
    }

    // ---- Payment Link paid ----
    if (event === 'payment_link.paid') {
      const link = evt?.payload?.payment_link?.entity;
      if (link?.id) {
        const payment = await Payment.findOneAndUpdate(
          { paymentLinkId: link.id },
          { $set: { status: 'paid', paymentLinkStatus: link.status } },
          { new: true }
        );

        if (payment) {
          const businessPaymentMethod = coercePaymentMethod(
            payment.paymentMethod,
            payment?.checkoutSnapshot?.orderType
          );

          const targetOrderId =
            payment?.notes?.platformOrderId || payment?.checkoutSnapshot?.existingOrderId || null;

          if (targetOrderId) {
            const updated = await Order.findByIdAndUpdate(
              targetOrderId,
              { $set: { paymentStatus: 'COMPLETED', paymentMethod: businessPaymentMethod } },
              { new: true }
            );

            if (updated) {
              if (!payment.appOrderId || String(payment.appOrderId) !== String(targetOrderId)) {
                payment.appOrderId = targetOrderId;
                await payment.save();
              }

              if (payment?.razorpay_payment_id) {
                await ensureTransfersAfterCapture(payment);
              }

              const io = req.app?.get?.('io');
              if (io) io.emit('orderStatusUpdate', updated);
            }
          } else if (!payment.appOrderId) {
            const orderDoc = await Order.create(
              mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment)
            );
            payment.appOrderId = orderDoc._id;
            await payment.save();

            if (payment?.razorpay_payment_id) {
              await ensureTransfersAfterCapture(payment);
            }

            const io = req.app?.get?.('io');
            if (io) io.emit('newOrder', orderDoc);
          }
        }
      }
    }

    // ---- Failure ----
    if (event === 'payment.failed') {
      const pay = evt?.payload?.payment?.entity;
      if (pay?.order_id) {
        await Payment.findOneAndUpdate(
          { razorpay_order_id: pay.order_id },
          { $set: { status: 'failed', razorpay_payment_id: pay.id } }
        );
      }
    }

    // ===================== Transfers & Settlements (NEW) =====================

    // transfer.processed — update transfer status and attach settlement metadata inside notes
    if (event === 'transfer.processed') {
      const tr = evt?.payload?.transfer?.entity;
      if (tr?.id) {
        const payment = await Payment.findOne({ 'transfers.transfer_id': tr.id });
        if (payment) {
          const t = payment.transfers.find((x) => x.transfer_id === tr.id);
          if (t) {
            t.status = tr.status || 'processed';
            // store extra fields safely inside notes to avoid schema changes
            t.notes = {
              ...(t.notes || {}),
              settlement: {
                id: tr.settlement_id || null,
                utr: tr.utr || null,
                processed_at: tr.settled_at ? new Date(tr.settled_at * 1000).toISOString() : null,
                fees: tr.fees || 0,
                tax: tr.tax || 0,
                status: tr.status || 'processed',
              },
            };
            await payment.save();
          }
        }
      }
    }

    // transfer.failed / transfer.reversed
    if (event === 'transfer.failed' || event === 'transfer.reversed') {
      const tr = evt?.payload?.transfer?.entity;
      if (tr?.id) {
        const payment = await Payment.findOne({ 'transfers.transfer_id': tr.id });
        if (payment) {
          const t = payment.transfers.find((x) => x.transfer_id === tr.id);
          if (t) {
            t.status = tr.status || (event === 'transfer.failed' ? 'failed' : 'reversed');
            t.notes = {
              ...(t.notes || {}),
              failure_reason: tr.failure_reason || 'unknown',
            };
            await payment.save();
          }
        }
      }
    }

    // settlement.created / settlement.processed — mark all related transfers' notes.settlement
    if (event === 'settlement.created' || event === 'settlement.processed') {
      const s = evt?.payload?.settlement?.entity;
      if (s?.id) {
        // Update any transfers that already stored settlement.id in notes
        await Payment.updateMany(
          { 'transfers.notes.settlement.id': s.id },
          {
            $set: {
              'transfers.$[elem].notes.settlement.status': s.status || event.split('.')[1],
              'transfers.$[elem].notes.settlement.utr': s.utr || null,
              'transfers.$[elem].notes.settlement.processed_at': s.processed_at
                ? new Date(s.processed_at * 1000).toISOString()
                : null,
            },
          },
          {
            arrayFilters: [{ 'elem.notes.settlement.id': s.id }],
          }
        );
      }
    }

    return res.json({ received: true });
  } catch (err) {
    console.error('webhook error:', err);
    return res.status(500).send('Webhook error');
  }
};

/* ---------------------------- OAuth Handlers (Step-2) ---------------------------- */

// GET /api/razorpay/connect?businessId=...
exports.startOAuth = async (req, res) => {
  try {
    const businessId = String(req.query.businessId || '');
    if (!businessId) return res.status(400).send('businessId missing');

    const state = putState(businessId);
    const params = new URLSearchParams({
      client_id: process.env.RZP_OAUTH_CLIENT_ID,
      response_type: 'code',
      redirect_uri: process.env.RZP_OAUTH_REDIRECT_URI,
      scope: 'read_write',
      state,
    });

    return res.redirect(`https://auth.razorpay.com/authorize?${params.toString()}`);
  } catch (e) {
    console.error('startOAuth error', e);
    return res.status(500).send('Unable to start OAuth');
  }
};

// GET /api/razorpay/callback?code=...&state=...
exports.oauthCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state) return res.status(400).send('missing code/state');

    const businessId = takeState(String(state));
    if (!businessId) return res.status(400).send('invalid state');

    const decodedCode = decodeURIComponent(String(code));

    const body = {
      client_id: process.env.RZP_OAUTH_CLIENT_ID,
      client_secret: process.env.RZP_OAUTH_CLIENT_SECRET,
      grant_type: 'authorization_code',
      redirect_uri: process.env.RZP_OAUTH_REDIRECT_URI,
      code: decodedCode,
      mode: process.env.RZP_OAUTH_MODE || 'test',
    };

    const resp = await fetch('https://auth.razorpay.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      console.error('OAuth token exchange failed:', errTxt);
      return res.status(400).send('Token exchange failed');
    }

    const tok = await resp.json();
    const expiresAt = new Date(Date.now() + Number(tok.expires_in || 0) * 1000);

    await RazorpayOAuth.findOneAndUpdate(
      { businessId },
      {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        scope: tok.scope,
        token_type: tok.token_type || 'Bearer',
        expires_at: expiresAt,
        raw: tok,
      },
      { upsert: true, new: true }
    );

    return res.redirect('/owner/settings/payments?connected=razorpay');
  } catch (e) {
    console.error('oauthCallback error', e);
    return res.status(500).send('OAuth callback error');
  }
};

/* -------------------------- Optional: refresh helper -------------------------- */
exports.getFreshAccessToken = async function getFreshAccessToken(businessId) {
  const rec = await RazorpayOAuth.findOne({ businessId });
  if (!rec) return null;

  if (rec.expires_at && rec.expires_at.getTime() - Date.now() > 60_000) {
    return rec.access_token;
  }

  const resp = await fetch('https://auth.razorpay.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.RZP_OAUTH_CLIENT_ID,
      client_secret: process.env.RZP_OAUTH_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: rec.refresh_token,
    }),
  });

  if (!resp.ok) return rec.access_token; // fallback to old token
  const tok = await resp.json();
  rec.access_token = tok.access_token;
  rec.refresh_token = tok.refresh_token || rec.refresh_token;
  rec.expires_at = new Date(Date.now() + Number(tok.expires_in || 0) * 1000);
  rec.scope = tok.scope;
  rec.token_type = tok.token_type || 'Bearer';
  rec.raw = tok;
  await rec.save();
  return rec.access_token;
};



// GET /api/payments/settlements?from=<iso>&to=<iso>&count=50&skip=0
exports.listSettlements = async (req, res) => {
  try {
    const { from, to, count = 50, skip = 0, status } = req.query || {};
    const auth = Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
    ).toString('base64');

    const qs = new URLSearchParams();
    if (from) qs.append('from', Math.floor(new Date(from).getTime() / 1000));
    if (to) qs.append('to', Math.floor(new Date(to).getTime() / 1000));
    if (status) qs.append('status', status);
    qs.append('count', String(count));
    qs.append('skip', String(skip));

    const resp = await fetch(`https://api.razorpay.com/v1/settlements?${qs.toString()}`, {
      headers: { Authorization: `Basic ${auth}` },
    });

    const data = await resp.json();
    if (!resp.ok) {
      console.error('listSettlements error:', data);
      return res.status(resp.status).json(data);
    }
    res.json(data);
  } catch (e) {
    console.error('listSettlements exception:', e);
    res.status(500).json({ error: 'server_error' });
  }
};

// GET /api/payments/settlements/:id
exports.getSettlement = async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id) return res.status(400).json({ error: 'id required' });

    const auth = Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
    ).toString('base64');

    const resp = await fetch(`https://api.razorpay.com/v1/settlements/${id}`, {
      headers: { Authorization: `Basic ${auth}` },
    });

    const data = await resp.json();
    if (!resp.ok) {
      console.error('getSettlement error:', data);
      return res.status(resp.status).json(data);
    }
    res.json(data);
  } catch (e) {
    console.error('getSettlement exception:', e);
    res.status(500).json({ error: 'server_error' });
  }
};
