const crypto = require("crypto");
const mongoose = require("mongoose");
const PDFDocument = require("pdfkit");
const fetch = (...args) =>
  import("node-fetch").then(({ default: f }) => f(...args));

const Payment = require("../models/paymentModel");
const Order = require("../models/orderModel");
const RazorpayOAuth = require("../models/razorpayOAuthModel");
const Partners = require("../models/partnersModel");
const Business = require("../models/businessModel"); // must have a 'subdomain' field
const LinkedAccount = require("../models/razorpayLinkedAccountModel");
const CustomerAddress = require("../models/customerAddress");
const User = require("../models/userModel");
const Invoice = require("../models/invoiceModel");

const rzpLib = require("../../lib/razorpay");
const { routeApi, getRazorpay, verifyWebhookSignature } = rzpLib;

/* ----------------------------------- Helpers ------------------------------------ */
const toNum = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const toPaise = (rupees) => Math.round(toNum(rupees, 0) * 100);
const fromPaise = (paise) => Math.round(toNum(paise, 0)) / 100;

function derivePaymentMethod(orderType) {
  if (orderType === "pickup" || orderType === "dineOut") return "PICKUP_ONLINE";
  return "DELIVERY_ONLINE";
}
function coercePaymentMethod(val, fallbackOrderType) {
  const allowed = [
    "PICKUP_COD",
    "PICKUP_ONLINE",
    "DELIVERY_COD",
    "DELIVERY_ONLINE",
  ];
  if (allowed.includes(val)) return val;
  return derivePaymentMethod(fallbackOrderType);
}

function toObjectId(x) {
  try {
    const s = String(x);
    return s && mongoose.Types.ObjectId.isValid(s)
      ? new mongoose.Types.ObjectId(s)
      : null;
  } catch {
    return null;
  }
}

/** Derive userId from body, req.user, or snapshot */
function inferUserId({ bodyUserId, reqUser, snapshot }) {
  return (
    toObjectId(bodyUserId) ||
    toObjectId(reqUser?._id) ||
    toObjectId(snapshot?.userId) ||
    toObjectId(snapshot?.user?._id) ||
    null
  );
}

/** Derive storeIds (restaurantId) from body or snapshot */
function inferStoreIds({ bodyStoreIds, snapshot }) {
  const arr = [];

  // from body
  if (Array.isArray(bodyStoreIds)) {
    bodyStoreIds.forEach((id) => {
      const o = toObjectId(id);
      if (o) arr.push(o);
    });
  } else if (bodyStoreIds) {
    const o = toObjectId(bodyStoreIds);
    if (o) arr.push(o);
  }

  // fallback from snapshot.businessGroups
  if (snapshot?.businessGroups && Array.isArray(snapshot.businessGroups)) {
    snapshot.businessGroups.forEach((bg) => {
      const o = toObjectId(bg.businessId);
      if (o) arr.push(o);
    });
  }

  // fallback from snapshot.restaurantId
  const snapRid =
    snapshot?.restaurantId && typeof snapshot.restaurantId === "object"
      ? snapshot.restaurantId._id
      : snapshot?.restaurantId;

  const o2 = toObjectId(snapRid);
  if (o2) arr.push(o2);

  // deduplicate based on string representation
  const uniqueStrings = Array.from(new Set(arr.filter(Boolean).map(String)));
  return uniqueStrings.map(x => new mongoose.Types.ObjectId(x));
}

/*  Resolve tenant (business) from request host or explicit body  */
async function resolveBusinessId(req, providedId) {
  if (providedId) return providedId;

  const rawHost = (req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();
  const hostname = rawHost.split(":")[0];
  if (!hostname || hostname === "localhost") {
    const hint = String(req.query?.subdomain || "").trim();
    if (!hint) return null;
    const biz = await Business.findOne(
      { subdomain: hint.toLowerCase() },
      { _id: 1 }
    ).lean();
    return biz?._id || null;
  }

  const parts = hostname.split(".");
  let sub = parts[0]?.toLowerCase();
  if (sub === "www") sub = parts[1]?.toLowerCase();
  if (!sub) return null;

  const biz = await Business.findOne({ subdomain: sub }, { _id: 1 }).lean();
  return biz?._id || null;
}

/*  Order mapping helpers  */
async function getCustomerPhoneFromAddress(addressId) {
  if (!addressId) return null;
  try {
    // If addressId is already an object with phone, return it
    if (typeof addressId === "object" && addressId.phone) {
      return addressId.phone;
    }
    // If it's an ObjectId, fetch the address
    if (mongoose.Types.ObjectId.isValid(addressId)) {
      const address = await CustomerAddress.findById(addressId).lean();
      return address?.phone || null;
    }
  } catch (err) {
    console.warn("[getCustomerPhoneFromAddress] Error fetching address:", err);
  }
  return null;
}

function mapSnapshotItem(it = {}) {
  const qty = toNum(it.quantity, 1);
  const lineKind = it.lineKind === "offer" ? "offer" : "standard";
  const unitPrice = it.unitPrice != null ? toNum(it.unitPrice, NaN) : undefined;
  const offerPrice =
    it.offerPrice != null ? toNum(it.offerPrice, NaN) : undefined;
  const totalPrice = toNum(it.totalPrice, 0);
  const isLoose =
    it?.meta?.loose === true ||
    ["kg", "g", "ltr", "ml"].includes(
      String(it?.meta?.unit || "").toLowerCase()
    );

  let lineTotal;
  if (lineKind === "offer") {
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
    foodType: it.foodType || (it.isVeg ? "veg" : "non-veg") || "veg",
    lineKind,
    unitPrice: Number.isFinite(unitPrice) ? unitPrice : undefined,
    offerType: it.offerType ?? null,
    offerPrice: Number.isFinite(offerPrice) ? offerPrice : undefined,
    packQty: it.packQty != null ? toNum(it.packQty, NaN) : undefined,
    lineTotal,
    meta: it.meta || {},
  };
}
async function mapSnapshotToOrderDoc(snapshot = {}, payment = {}) {
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const subtotalAmount = toNum(
    snapshot.subtotalAmount,
    toNum(
      snapshot?.calculatedCharges?.subtotalAmount,
      items.reduce((s, x) => s + toNum(mapSnapshotItem(x).lineTotal, 0), 0)
    )
  );
  const deliveryCharge = toNum(
    snapshot.deliveryCharge,
    toNum(snapshot?.calculatedCharges?.deliveryCharge, 0)
  );
  const gstAmount = toNum(
    snapshot.gstAmount,
    toNum(snapshot?.calculatedCharges?.gstAmount, 0)
  );
  const gstPercentage = toNum(
    snapshot.gstPercentage,
    toNum(snapshot?.calculatedCharges?.gstPercentage, 5)
  );
  const totalAmount = toNum(
    snapshot.totalAmount,
    toNum(
      snapshot?.calculatedCharges?.totalAmount,
      subtotalAmount + deliveryCharge + gstAmount
    )
  );

  const restaurantId =
    snapshot.restaurantId && typeof snapshot.restaurantId === "object"
      ? snapshot.restaurantId._id
      : snapshot.restaurantId;

  const orderType = ["pickup", "delivery", "dineOut"].includes(
    snapshot.orderType
  )
    ? snapshot.orderType
    : "delivery";

  // For online payments, ensure paymentMethod is set correctly
  // If paymentMethod is not set or invalid, default to online payment method based on orderType
  let paymentMethod = coercePaymentMethod(snapshot.paymentMethod, orderType);
  // If paymentMethod is still not valid (e.g., snapshot.paymentMethod was "COD" or missing),
  // and this is being called from payment verification, default to online payment
  if (!paymentMethod || (!snapshot.paymentMethod && payment)) {
    paymentMethod = derivePaymentMethod(orderType);
  }

  const mappedItems = items.map(mapSnapshotItem);
  const customerAddress =
    snapshot.addressId || snapshot.customerAddress || undefined;

  // Determine customer phone number based on order type
  let customerPhone = 0;

  if (orderType === "pickup" || orderType === "dineOut") {
    // For pickup/dineOut: Get from pickupPhoneNumber first, then fallback
    const pickupPhone = snapshot.pickupPhoneNumber || snapshot.customerPhone;
    if (pickupPhone) {
      // Remove any non-numeric characters and convert to number
      const phoneStr = String(pickupPhone).replace(/\D/g, "");
      customerPhone = toNum(phoneStr, 0);
    }
  } else {
    // For delivery: Get from customerAddress first
    if (snapshot.customerAddressData?.phone) {
      // New address form data
      const phoneStr = String(snapshot.customerAddressData.phone).replace(/\D/g, "");
      customerPhone = toNum(phoneStr, 0);
    } else if (customerAddress && typeof customerAddress === "object" && customerAddress.phone) {
      // Populated customerAddress object
      const phoneStr = String(customerAddress.phone).replace(/\D/g, "");
      customerPhone = toNum(phoneStr, 0);
    } else if (customerAddress) {
      // customerAddress is an ID, fetch it
      const addressPhone = await getCustomerPhoneFromAddress(customerAddress);
      if (addressPhone) {
        const phoneStr = String(addressPhone).replace(/\D/g, "");
        customerPhone = toNum(phoneStr, 0);
      }
    }

    // Final fallback to snapshot customerPhone
    if (customerPhone === 0 && snapshot.customerPhone) {
      const phoneStr = String(snapshot.customerPhone).replace(/\D/g, "");
      customerPhone = toNum(phoneStr, 0);
    }
  }

  // Get customer name from snapshot, or fetch from User model if userId is available
  let customerName = snapshot.customerName || "Customer";
  const userId = snapshot.user || snapshot.userId || payment.userId;
  if (!snapshot.customerName && userId) {
    try {
      const user = await User.findById(userId).select("username name").lean();
      if (user) {
        customerName = user.username || user.name || "Customer";
      }
    } catch (err) {
      console.warn("[mapSnapshotToOrderDoc] Failed to fetch user name:", err);
    }
  }

  // Multi-store tracking fields
  const batchId = snapshot.batchId || null;
  const batchMeta = snapshot.batchMeta || { totalStores: 1, storeIndex: 1, combinedTotal: 0 };

  return {
    user: userId,
    customerName,
    customerPhone,
    items: mappedItems,
    customerAddress,
    subtotalAmount,
    deliveryCharge,
    gstAmount,
    gstPercentage,
    totalAmount,
    paymentMethod,
    paymentStatus: "COMPLETED",
    status: "ORDER_PLACED",
    restaurantId,
    restaurantName: snapshot.restaurantName,
    orderType,
    deliveryTime: Math.max(0, toNum(snapshot.deliveryTime, 0)),
    batchId,
    batchMeta,
  };
}

/* --------------------- OAuth helpers (lookup fresh tokens) ---------------------- */
async function getOAuthAuthForBusiness(businessId) {
  if (!businessId) return null;

  // Guard against stringified objects or invalid formats
  businessId = toObjectId(businessId);
  if (!businessId) return null;

  // Get OAuth tokens from Partners model (database)
  const partner = await Partners.findOne({ businessId, isConnected: true });

  if (!partner || !partner.access_token || !partner.public_token) {
    console.log(`[OAuth] No connected partner found for business: ${businessId}`);
    return null;
  }

  // Check if token is expiring soon and refresh if needed
  if (partner.isExpiringSoon()) {
    console.log(`[OAuth] Token expiring soon for business: ${businessId}, refreshing...`);
    const partnerController = require("./partnerController");
    await partnerController.getFreshAccessToken(businessId);
    // Reload partner data after refresh
    const refreshedPartner = await Partners.findOne({ businessId });
    if (refreshedPartner && refreshedPartner.access_token) {
      return {
        accessToken: refreshedPartner.access_token,
        publicToken: refreshedPartner.public_token,
        accountId: refreshedPartner.razorpay_account_id,
      };
    }
  }

  return {
    accessToken: partner.access_token,
    publicToken: partner.public_token,
    accountId: partner.razorpay_account_id,
  };
}

/* ----------------------------- Route (split) helpers ------------------------------ */
// Normalize store ids (string/ObjectId) and de-duplicate
function normalizeStoreIds(input = []) {
  const out = [];
  const seen = new Set();
  for (const v of input) {
    if (v == null) continue;
    const s = String(v).trim().replace(/^ObjectId\(|\)$/g, '').replace(/^"|"$/g, '');
    let key = s;
    try {
      key = new mongoose.Types.ObjectId(s).toString();
    } catch (_) { }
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
    if (mongoose.Types.ObjectId.isValid(s)) out.add(new mongoose.Types.ObjectId(s)); // ObjectId form
  }
  return Array.from(out);
}

// Small numeric helpers
const num0 = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const pct01 = (v, d = 90) => {
  const n = num0(v, d);
  return Math.min(Math.max(n, 0), 100);
};

// Proportional allocation based on cart data, last store gets remainder
function allocateBaseShares(totalPaise, storeIds = [], checkoutSnapshot = {}) {
  const n = Math.max(1, storeIds.length);
  const out = new Map();

  if (n === 1) {
    out.set(String(storeIds[0]), Number(totalPaise));
    return out;
  }

  // Try to find grouped totals from snapshot
  const groupWeights = {};
  let totalWeight = 0;

  // Method 1: from frontend businessGroups
  if (Array.isArray(checkoutSnapshot?.businessGroups)) {
    checkoutSnapshot.businessGroups.forEach(g => {
      const gSid = g.businessId || g.restaurantId;
      const amount = Number(g.totalAmount || g.subtotal) || 0;
      if (gSid && amount > 0) {
        groupWeights[String(gSid)] = amount;
        totalWeight += amount;
      }
    });
  }
  // Method 1b: from items line totals
  else if (Array.isArray(checkoutSnapshot?.items)) {
    checkoutSnapshot.items.forEach(item => {
      const iSid = item.restaurantId || item.businessId;
      const amount = Number(item.totalPrice || item.lineTotal) || 0;
      if (iSid && amount > 0) {
        groupWeights[String(iSid)] = (groupWeights[String(iSid)] || 0) + amount;
        totalWeight += amount;
      }
    });
  }
  // Method 2: from calculatedCharges.perCartDelivery or something if we can't find groups
  // If we can't find specific weights, fallback to even split

  const hasWeights = totalWeight > 0 && storeIds.every(sid => groupWeights[String(sid)]);

  let used = 0;
  storeIds.forEach((sid, idx) => {
    let alloc = 0;
    if (idx === n - 1) {
      alloc = Number(totalPaise) - used; // strict remainder
    } else {
      if (hasWeights) {
        const ratio = groupWeights[String(sid)] / totalWeight;
        alloc = Math.floor(Number(totalPaise) * ratio);
      } else {
        alloc = Math.floor(Number(totalPaise) / n); // fallback even split
      }
    }
    used += alloc;
    out.set(String(sid), Math.max(0, alloc));
  });

  return out;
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
      (mongoose.Types.ObjectId.isValid(sid) ? linkByStore.get(new mongoose.Types.ObjectId(sid).toString()) : null);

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
async function computeTransfersVariableSplit({ storeIds = [], amount, currency = 'INR', appOrderId, checkoutSnapshot = {} }) {
  const normalized = normalizeStoreIds(storeIds);
  if (normalized.length === 0) return [];

  const totalPaise = Number(amount);
  if (!Number.isFinite(totalPaise) || totalPaise <= 0) return [];

  const baseShares = allocateBaseShares(totalPaise, normalized, checkoutSnapshot);
  const idsForQuery = expandIdsForQuery(normalized);
  const filter = { storeId: { $in: idsForQuery }, account_id: { $exists: true, $ne: null } };

  const links = await LinkedAccount.find(filter).lean();

  const transfers = [];

  for (const sid of normalized) {
    const link =
      links.find(
        (la) =>
          (la.storeId?.toString?.() || String(la.storeId)) === sid ||
          (mongoose.Types.ObjectId.isValid(sid) &&
            (la.storeId?.toString?.() || String(la.storeId)) === new mongoose.Types.ObjectId(sid).toString())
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

/* ----------------------------- Transfers utilities ------------------------------ */
/**
 * Policy: Variable split based on LinkedAccount configuration (splitRatio, fixedDeduction)
 * Falls back to 100% to first store if no configuration found.
 */
async function computeDefaultTransfers({
  storeIds = [],
  amount,
  currency = "INR",
  appOrderId,
}) {
  if (!Array.isArray(storeIds) || storeIds.length === 0) return [];

  // Try variable split first
  const variableTransfers = await computeTransfersVariableSplit({
    storeIds,
    amount,
    currency,
    appOrderId,
  });

  if (variableTransfers.length > 0) {
    return variableTransfers;
  }

  // Fallback: 100% to first store (legacy behavior)
  const first = String(storeIds[0]);
  const link = await LinkedAccount.findOne({ storeId: first }).lean();
  if (!link?.account_id || link.status !== "activated") {
    console.warn("[Route] No activated linked account for store", first);
    return [];
  }

  return [
    {
      account: link.account_id,
      amount, // paise
      currency,
      notes: { storeId: first, appOrderId: String(appOrderId || "") },
    },
  ];
}

/**
 * Ensure transfers exist after payment capture.
 */
async function ensureTransfersAfterCapture(paymentDoc) {
  try {
    if (
      Array.isArray(paymentDoc.transfers) &&
      paymentDoc.transfers.length > 0
    ) {
      return;
    }

    let storeIds = Array.isArray(paymentDoc.storeIds) ? paymentDoc.storeIds.slice() : [];

    if ((!storeIds || storeIds.length === 0) && paymentDoc.appOrderId) {
      const ord = await Order.findById(paymentDoc.appOrderId).select('storeId restaurantId').lean();
      if (ord?.storeId) storeIds = [String(ord.storeId)];
      else if (ord?.restaurantId) storeIds = [String(ord.restaurantId)];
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
    console.error("[Route] ensureTransfersAfterCapture error:", e);
  }
}

/* ----------------------------- Backfill utilities ------------------------------ */
async function backfillPaymentFromOrder(payment, orderDoc) {
  if (!payment || !orderDoc) return;
  let changed = false;

  if (!payment.userId && orderDoc.user) {
    const u = toObjectId(orderDoc.user);
    if (u) {
      payment.userId = u;
      changed = true;
    }
  }
  if (
    (!payment.storeIds || payment.storeIds.length === 0) &&
    orderDoc.restaurantId
  ) {
    const s = toObjectId(orderDoc.restaurantId);
    if (s) {
      payment.storeIds = [s];
      changed = true;
    }
  }
  if (changed) await payment.save();
}

/* ---------------------------------- Controllers --------------------------------- */

// POST /api/payments/order
// exports.createOrder = async (req, res) => {
//   try {
//     const {
//       amount,
//       currency = "INR",
//       receipt,
//       notes = {},
//       transfers = [], // If client sends explicit transfers (platform-keys mode), we honor it.
//       checkoutSnapshot = {},
//       userId,
//       storeIds = [],
//       paymentMethod: clientPaymentMethod,
//       businessId: businessIdFromBody,
//     } = req.body || {};

//     const resolvedBusinessId = await resolveBusinessId(req, businessIdFromBody);

//     const paise = toPaise(amount);
//     if (!paise || paise < 100) {
//       return res.status(400).json({ error: "Amount must be >= ₹1.00" });
//     }

//     const orderType = checkoutSnapshot?.orderType;
//     const derivedBusinessMethod = coercePaymentMethod(
//       clientPaymentMethod || checkoutSnapshot?.paymentMethod,
//       orderType
//     );

//     // Infer user & store
//     const inferredUserId = inferUserId({
//       bodyUserId: userId,
//       reqUser: req.user,
//       snapshot: checkoutSnapshot,
//     });

//     // StoreIds and businessId are the same - use resolvedBusinessId if available, else infer from snapshot
//     let inferredStoreIds = [];
//     if (resolvedBusinessId) {
//       inferredStoreIds = [resolvedBusinessId];
//     } else {
//       inferredStoreIds = inferStoreIds({
//         bodyStoreIds: storeIds,
//         snapshot: checkoutSnapshot,
//       });
//     }

//     let order = null;
//     let checkoutKeyToUse = null;
//     let mode = "legacy";
//     let mode_reason = "legacy_fallback";

//     // OAuth path (payments go to connected account)
//     let oauthAuth = null;
//     if (resolvedBusinessId) {
//       oauthAuth = await getOAuthAuthForBusiness(String(resolvedBusinessId));
//     }

//     if (oauthAuth?.accessToken && oauthAuth?.publicToken) {
//       console.log("[OAuth] Using hardcoded OAuth credentials for your Razorpay account:", {
//         businessId: resolvedBusinessId,
//         hasAccessToken: !!oauthAuth.accessToken,
//         publicToken: oauthAuth.publicToken,
//         accountId: oauthAuth.accountId,
//       });

//       // Get business details to populate app_name and app_id
//       let businessName = "B2B Platform";
//       let appId = resolvedBusinessId ? String(resolvedBusinessId) : "b2b-platform";

//       if (resolvedBusinessId) {
//         try {
//           const business = await Business.findById(resolvedBusinessId).select('name').lean();
//           if (business) {
//             businessName = business.name || businessName;
//           }
//         } catch (err) {
//           console.error("Error fetching business:", err);
//         }
//       }

//       // Add app metadata to notes for display in Razorpay dashboard
//       const enhancedNotes = {
//         ...notes,
//         app_name: businessName,
//         app_id: appId,
//         platform: "b2b-shopatb2b",
//       };

//       // For Technology Partner integration, app_name and app_id go in notes only
//       // Razorpay identifies the app from the OAuth credentials used in the Authorization header
//       const orderData = {
//         amount: paise,
//         currency,
//         receipt,
//         notes: enhancedNotes,
//       };

//       console.log("[OAuth] Creating order with data:", { 
//         amount: paise, 
//         currency, 
//         notes: enhancedNotes 
//       });

//       const r = await fetch("https://api.razorpay.com/v1/orders", {
//         method: "POST",
//         headers: {
//           "Content-Type": "application/json",
//           Authorization: `Bearer ${oauthAuth.accessToken}`,
//         },
//         body: JSON.stringify(orderData),
//       });

//       if (!r.ok) {
//         const t = await r.text();
//         console.error("[OAuth] Order creation failed for business:", {
//           businessId: resolvedBusinessId,
//           accountId: oauthAuth.accountId,
//           status: r.status,
//           error: t
//         });
//         console.error("Full OAuth credentials:", {
//           hasAccessToken: !!oauthAuth.accessToken,
//           publicToken: oauthAuth.publicToken,
//         });
//         mode_reason = "oauth_create_failed";
//       } else {
//         order = await r.json();
//         checkoutKeyToUse = oauthAuth.publicToken;
//         mode = "oauth";
//         mode_reason = "ok";
//         console.log("[OAuth] Order created successfully:", {
//           orderId: order.id,
//           publicToken: checkoutKeyToUse,
//         });
//       }
//     } else if (resolvedBusinessId) {
//       console.log("[OAuth] Business ID provided but no OAuth credentials available");
//       mode_reason = "oauth_not_connected";
//     }

//     // Platform keys (Route applies here)
//     let finalTransfers = Array.isArray(transfers) ? transfers : [];
//     if (!order) {
//       const rzp = getRazorpay();

//       // If client didn't send transfers, compute defaults using storeIds
//       if (finalTransfers.length === 0 && inferredStoreIds.length > 0) {
//         finalTransfers = await computeDefaultTransfers({
//           storeIds: inferredStoreIds,
//           amount: paise,
//           currency,
//           appOrderId: null,
//         });
//       }

//       // Get business details to populate app_name and app_id
//       let businessName = "B2B Platform";
//       let appId = resolvedBusinessId ? String(resolvedBusinessId) : "b2b-platform";

//       if (resolvedBusinessId) {
//         try {
//           const business = await Business.findById(resolvedBusinessId).select('name').lean();
//           if (business) {
//             businessName = business.name || businessName;
//           }
//         } catch (err) {
//           console.error("Error fetching business:", err);
//         }
//       }

//       // Add app metadata to notes for display in Razorpay dashboard
//       const enhancedNotes = {
//         ...notes,
//         app_name: businessName,
//         app_id: appId,
//         platform: "b2b-shopatb2b",
//       };

//       // For Technology Partner integration, app_name and app_id go in notes only
//       // Platform mode uses the RAZORPAY_KEY_ID which corresponds to the app
//       order = await rzp.orders.create({
//         amount: paise,
//         currency,
//         receipt,
//         notes: enhancedNotes,
//         ...(finalTransfers.length ? { transfers: finalTransfers } : {}),
//       });

//       checkoutKeyToUse = process.env.RAZORPAY_KEY_ID;
//     }

//     // Persist intended transfers when in platform mode (pre-attached or client-provided)
//     const transfersToSave = mode === "oauth" ? [] : finalTransfers;

//     // Determine the businessId from resolvedBusinessId or from inferredStoreIds (they're the same)
//     const finalBusinessId = resolvedBusinessId || (inferredStoreIds && inferredStoreIds.length > 0 ? inferredStoreIds[0] : null);

//     const paymentDoc = await Payment.create({
//       userId: inferredUserId || null,
//       storeIds: inferredStoreIds || [],
//       businessId: finalBusinessId,
//       amount: order.amount,
//       currency: order.currency,
//       receipt: order.receipt || order.id,
//       razorpay_order_id: order.id,
//       status: "created",
//       transfers: transfersToSave,
//       paymentMode: mode, // Store the mode: "oauth" or "legacy"
//       checkoutSnapshot: {
//         ...checkoutSnapshot,
//         businessId: finalBusinessId ? String(finalBusinessId) : undefined,
//         paymentMode: mode, // Also store in snapshot for reference
//       },
//       notes,
//       paymentMethod: derivedBusinessMethod,
//     });

//     console.log("[createOrder] Sending response to frontend:", {
//       key: checkoutKeyToUse,
//       mode,
//       businessId: resolvedBusinessId || null,
//       mode_reason,
//       orderId: order.id,
//     });

//     return res.json({
//       key: checkoutKeyToUse,
//       order,
//       paymentId: paymentDoc._id,
//       mode,
//       businessId: resolvedBusinessId || null,
//       mode_reason,
//     });
//   } catch (err) {
//     if (err.code === "RAZORPAY_KEYS_MISSING") {
//       return res
//         .status(503)
//         .json({
//           onlinePayments: false,
//           reason: "Razorpay keys not configured",
//         });
//     }
//     console.error("createOrder error:", err);
//     return res.status(500).json({ error: "Failed to create order" });
//   }
// };

// Technology Partner createOrder using OAuth credentials from database
// POST /api/payments/order
// POST /api/payments/order
exports.createOrder = async (req, res) => {
  try {
    // ----------------------- Resolve business / OAuth -----------------------
    const resolvedBusinessId = await resolveBusinessId(req, req.body?.businessId);

    let oauthAuth = null;
    let PUBLIC_TOKEN = null; // what the client uses (key_id/public token)
    let ACCESS_TOKEN = null; // server-side OAuth access token (if connected)

    if (resolvedBusinessId) {
      oauthAuth = await getOAuthAuthForBusiness(String(resolvedBusinessId));
      if (oauthAuth) {
        PUBLIC_TOKEN = oauthAuth.publicToken;
        ACCESS_TOKEN = oauthAuth.accessToken;
      }
    }

    // Fallback to platform keys if OAuth not available
    if (!PUBLIC_TOKEN || !ACCESS_TOKEN) {
      PUBLIC_TOKEN = process.env.RAZORPAY_KEY_ID;
      // ACCESS_TOKEN intentionally null → legacy branch
      console.log(`[createOrder] Using platform keys for business: ${resolvedBusinessId || "unknown"}`);
    }

    // ----------------------------- Inputs ----------------------------------
    const {
      amount,                        // rupees from client (base, without surcharge)
      currency = "INR",
      receipt,
      notes = {},
      transfers = [],
      checkoutSnapshot = {},
      userId,
      storeIds = [],
      businessId,
      paymentMethod: clientPaymentMethod,
      attachRouteSplit = true,
    } = req.body || {};

    // Infer user/store context
    const inferredUserId = inferUserId({ bodyUserId: userId, reqUser: req.user, snapshot: checkoutSnapshot });
    const inferredStoreIds = inferStoreIds({ bodyStoreIds: storeIds, snapshot: checkoutSnapshot });

    console.log("[createOrder] INFERRED STORE IDS:", inferredStoreIds, "from bodyStoreIds:", storeIds, "notes:", notes);

    // Determine payment method for fee logic
    const orderType = checkoutSnapshot?.orderType;
    const derivedPaymentMethod = coercePaymentMethod(
      clientPaymentMethod || checkoutSnapshot?.paymentMethod,
      orderType
    );

    // ----------------- 2% surcharge + 18% GST on surcharge -----------------
    // Apply only for *_ONLINE payment methods
    const isOnline =
      derivedPaymentMethod === "PICKUP_ONLINE" || derivedPaymentMethod === "DELIVERY_ONLINE";

    const basePaise = toPaise(amount) || 100;           // fallback ₹1 to avoid zero
    const surchargePaise = isOnline ? Math.round(basePaise * 0.02) : 0;     // 2% of base
    const gstOnSurchargePaise = isOnline ? Math.round(surchargePaise * 0.18) : 0; // 18% of surcharge
    const totalPaiseForGateway = basePaise + surchargePaise + gstOnSurchargePaise;

    // -------------------------- Route Split Prep ---------------------------
    let finalTransfers = Array.isArray(transfers) ? transfers : [];
    let route_reason = "none";
    let split_breakdown = null;

    if (attachRouteSplit && finalTransfers.length === 0 && inferredStoreIds.length > 0) {
      const normalized = normalizeStoreIds(inferredStoreIds);
      const baseShares = allocateBaseShares(totalPaiseForGateway, normalized, checkoutSnapshot);
      const idsForQuery = expandIdsForQuery(normalized);
      const filter = { storeId: { $in: idsForQuery }, account_id: { $exists: true, $ne: null } };
      const links = await LinkedAccount.find(filter).lean();

      console.log("[createOrder] Final Routing Debug -> normalized storeIds:", normalized, "baseShares Map:", Array.from(baseShares.entries()), "Found links:", links.map(l => ({ id: l.storeId, acc: l.account_id })));

      split_breakdown = buildSplitBreakdown({
        storeIds: normalized,
        links,
        baseShares,
        totalPaise: totalPaiseForGateway,
      });

      // Razorpay strictly rejects multiple transfers to the exact same account_id. We must aggregate them.
      const rawTransfers = split_breakdown.rows
        .map((row) => {
          const link = links.find(
            (la) =>
              (la.storeId?.toString?.() || String(la.storeId)) === row.storeId ||
              (mongoose.Types.ObjectId.isValid(row.storeId) &&
                (la.storeId?.toString?.() || String(la.storeId)) ===
                new mongoose.Types.ObjectId(row.storeId).toString())
          ) || null;

          if (!link?.account_id) return null;
          return {
            account: link.account_id,
            amount: row.storeAmountPaise,
            currency,
            storeId: row.storeId,
            ratio: row.ratio,
            allocatedBaseRupees: fromPaise(row.baseAllocatedPaise),
          };
        })
        .filter(Boolean);

      const aggregatedTransfers = {};
      for (const t of rawTransfers) {
        if (!aggregatedTransfers[t.account]) {
          aggregatedTransfers[t.account] = {
            account: t.account,
            amount: 0,
            currency: t.currency,
            notes: {
              type: "store_share_aggregated",
              storeIds: [],
              allocations: []
            }
          };
        }
        aggregatedTransfers[t.account].amount += t.amount;
        aggregatedTransfers[t.account].notes.storeIds.push(t.storeId);
        aggregatedTransfers[t.account].notes.allocations.push(`₹${t.allocatedBaseRupees}(${t.ratio}%)`);
      }

      finalTransfers = Object.values(aggregatedTransfers).map(t => {
        // Flatten arrays into strings for Razorpay notes limits
        t.notes.storeIds = t.notes.storeIds.join(",").slice(0, 250);
        t.notes.allocations = t.notes.allocations.join(",").slice(0, 250);
        return t;
      });

      route_reason = finalTransfers.length ? "matched_linked_accounts" : "no_linked_accounts_found";
    } else if (!attachRouteSplit) {
      route_reason = "attachRouteSplit_disabled";
    } else if (finalTransfers.length > 0) {
      route_reason = "transfers_provided_by_client";
    } else if (inferredStoreIds.length === 0) {
      route_reason = "no_store_id_in_request";
    }

    // ------------------------------ Notes ----------------------------------
    // Keep notes minimal! Razorpay limits notes size and length severely.
    // DO NOT dump massive JSON objects into notes.
    const cleanNotes = { ...notes };
    delete cleanNotes.storeId;       // from frontend fallback
    delete cleanNotes.restaurantName; // from frontend fallback

    let multiStoreName = "Multiple Stores";
    if (checkoutSnapshot?.businessGroups && Array.isArray(checkoutSnapshot.businessGroups)) {
      multiStoreName = checkoutSnapshot.businessGroups.map(bg => bg.restaurantName || bg.businessName || "Store").join(", ");
      // truncate to 250 logic below
    } else if (cleanNotes.restaurantName || checkoutSnapshot?.restaurantName) {
      multiStoreName = cleanNotes.restaurantName || checkoutSnapshot.restaurantName;
    }

    const maxString = (str) => typeof str === "string" && str.length > 250 ? str.slice(0, 247) + "..." : str;

    const razorpayNotes = {
      ...cleanNotes,
      restaurants: maxString(multiStoreName),
      app_name: "B2B Platform",
      app_id: "b2b-platform",
      platform: "b2b-shopatb2b",
      ...(inferredUserId ? { userId: String(inferredUserId) } : {}),
      ...(businessId ? { businessId: String(businessId) } : {}),
      ...(inferredStoreIds.length > 0 ? { storeIds: maxString(inferredStoreIds.map(String).join(",")) } : {}),
      fee_2pc_applied: isOnline ? "yes" : "no",
      fee_2pc_rupees: isOnline ? String(fromPaise(surchargePaise)) : "0",
      fee_gst_18pc_on_fee_rupees: isOnline ? String(fromPaise(gstOnSurchargePaise)) : "0",
    };

    // --------------------------- Create RZP Order --------------------------
    const baseOrderData = {
      amount: totalPaiseForGateway,   // base + 2% + 18% of that 2% for ONLINE
      currency,
      ...(receipt ? { receipt } : {}),
      notes: razorpayNotes,
    };

    let order;
    let checkoutKeyToUse = PUBLIC_TOKEN;

    if (ACCESS_TOKEN && oauthAuth) {
      // OAuth path - Do NOT send transfers array for direct submerchant requests
      const r = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ACCESS_TOKEN}`,
        },
        body: JSON.stringify(baseOrderData),
      });

      if (!r.ok) {
        const t = await r.text();
        console.error("[createOrder] OAuth order creation failed, falling back to legacy:", t);
        const rzp = getRazorpay();

        // Fallback to legacy
        const legacyOrderData = { ...baseOrderData };
        if (finalTransfers.length > 0) legacyOrderData.transfers = finalTransfers;

        try {
          order = await rzp.orders.create(legacyOrderData); // legacy fallback
          checkoutKeyToUse = process.env.RAZORPAY_KEY_ID;
        } catch (legacyErr) {
          console.error("[createOrder] Legacy fallback with transfers failed, retrying without transfers:", legacyErr.message || legacyErr);
          order = await rzp.orders.create(baseOrderData); // retry without transfers
          checkoutKeyToUse = process.env.RAZORPAY_KEY_ID;
          route_reason = "legacy_fallback_failed_transfers_removed";
          finalTransfers = [];
        }
      } else {
        order = await r.json();
        checkoutKeyToUse = PUBLIC_TOKEN;
        // OAuth mode means money went directly to submerchant. Route transfers are inapplicable.
        if (finalTransfers.length > 0) {
          route_reason = "oauth_direct_no_transfers";
          finalTransfers = [];
        }
      }
    } else {
      // Legacy (platform keys)
      const legacyOrderData = { ...baseOrderData };
      if (finalTransfers.length > 0) legacyOrderData.transfers = finalTransfers;
      const rzp = getRazorpay();

      try {
        order = await rzp.orders.create(legacyOrderData);
        checkoutKeyToUse = process.env.RAZORPAY_KEY_ID;
      } catch (err) {
        console.error("[createOrder] ❌ Platform order creation with transfers failed:", JSON.stringify(err?.error || err.message));
        order = await rzp.orders.create(baseOrderData);
        checkoutKeyToUse = process.env.RAZORPAY_KEY_ID;
        route_reason = "pre_attach_failed_will_retry_post_capture";
        // DO NOT clear finalTransfers here — keep them so ensureTransfersAfterCapture can use them
      }
    }

    // ─────────────────────────── Multi-store helpers ───────────────────────────
    const bgGroups = checkoutSnapshot?.businessGroups;
    const isMultiStore = Array.isArray(bgGroups) && bgGroups.length > 1;

    // All store IDs — prefer businessGroups (accurate) over inferredStoreIds
    const finalStoreIds = isMultiStore
      ? bgGroups
        .map(g => { try { return new mongoose.Types.ObjectId(String(g.businessId)); } catch { return null; } })
        .filter(Boolean)
      : (inferredStoreIds || []);

    // Primary businessId — first store
    const primaryBusinessId = isMultiStore
      ? (() => { try { return new mongoose.Types.ObjectId(String(bgGroups[0].businessId)); } catch { return null; } })()
      : (businessId ? (() => { try { return new mongoose.Types.ObjectId(String(businessId)); } catch { return null; } })() : (inferredStoreIds?.[0] || null));

    // ─────────────────────────── Build multiStoreSplit ─────────────────────────
    let multiStoreSplit = { isSplit: false, totalStores: 1, stores: [] };

    if (isMultiStore) {
      const batchId = checkoutSnapshot.batchId || `BATCH-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

      const stores = bgGroups.map(g => {
        const gStoreId = String(g.businessId);
        // Backfill allocatedPaise from split_breakdown rows
        const row = split_breakdown?.rows?.find(r => String(r.storeId) === gStoreId);

        let storeObjId = null;
        try { storeObjId = new mongoose.Types.ObjectId(gStoreId); } catch { }

        return {
          storeId: storeObjId,
          businessId: storeObjId,
          storeName: g.businessName || g.restaurantName || 'Store',
          subtotalRupees: Number(g.subtotal || g.subtotalAmount || 0),
          deliveryChargeRupees: Number(g.deliveryCharge || 0),
          discountRupees: Number(g.discountAmount || 0),
          totalRupees: Number((g.subtotal || g.subtotalAmount || 0) + (g.deliveryCharge || 0) - (g.discountAmount || 0)),
          allocatedPaise: row?.baseAllocatedPaise || 0,
          linkedAccountId: row?.linkedAccountId || null,
          transferStatus: 'pending',
        };
      });

      multiStoreSplit = {
        isSplit: true,
        batchId,
        totalStores: bgGroups.length,
        stores,
      };
    }

    // ─────────────────────────── Persist ───────────────────────────────────────
    const paymentDoc = await Payment.create({
      userId: inferredUserId || null,
      businessId: primaryBusinessId,
      storeIds: finalStoreIds,
      appOrderIds: [],   // filled in verify() after orders are created

      amount: order.amount,
      currency: order.currency || 'INR',
      receipt: order.receipt || order.id,

      razorpay_order_id: order.id,
      status: 'created',
      paymentMode: ACCESS_TOKEN && oauthAuth ? 'oauth' : 'legacy',
      paymentMethod: derivedPaymentMethod,

      transfers: finalTransfers,
      split_breakdown,
      multiStoreSplit,

      surcharge: isOnline
        ? {
          applied: true,
          percent: 2,
          paise: surchargePaise,
          rupees: surchargePaise / 100,
          gst_percent_on_surcharge: 18,
          gst_paise_on_surcharge: gstOnSurchargePaise,
          gst_rupees_on_surcharge: gstOnSurchargePaise / 100,
          basePaise,
          chargedPaise: totalPaiseForGateway,
        }
        : { applied: false, basePaise, chargedPaise: totalPaiseForGateway },

      checkoutSnapshot,
      notes: razorpayNotes,
    });

    // ------------------------------ Response --------------------------------
    return res.json({
      key: checkoutKeyToUse,
      order,
      paymentId: paymentDoc._id,
      mode: ACCESS_TOKEN && oauthAuth ? "oauth" : "legacy",
      mode_reason: ACCESS_TOKEN && oauthAuth ? "ok" : "no_oauth_connection",
      route_mode: finalTransfers.length ? "pre-attached_variable_store" : "none",
      route_reason,
      split_breakdown,
      fee_2pc: {
        applied: isOnline,
        rupees: fromPaise(surchargePaise),
      },
      fee_gst_18pc_on_fee: {
        applied: isOnline,
        rupees: fromPaise(gstOnSurchargePaise),
      },
      total_rupees_for_gateway: fromPaise(totalPaiseForGateway),
    });
  } catch (err) {
    console.error("[createOrder] Error:", err);
    require('fs').writeFileSync('TEMP_ERR.log', JSON.stringify({ message: err.message, stack: err.stack, response: err.response || err }, null, 2));
    return res.status(500).json({
      error: "Failed to create order",
      detail: err?.message || "unknown_error",
    });
  }
};


// POST /api/payments/preview-split
// Preview split breakdown before creating order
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
              (mongoose.Types.ObjectId.isValid(row.storeId) &&
                (la.storeId?.toString?.() || String(la.storeId)) ===
                new mongoose.Types.ObjectId(row.storeId).toString())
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

// POST /api/payments/payment-link
exports.createPaymentLink = async (req, res) => {
  try {
    const rzp = getRazorpay();
    const {
      amount,
      customer = {},
      description = "Order Payment",
      notes = {},
      checkoutSnapshot = {},
      userId,
      storeIds = [],
      paymentMethod: clientPaymentMethod,
    } = req.body || {};

    const paise = toPaise(amount);
    if (!paise || paise < 100) {
      return res.status(400).json({ error: "Amount must be >= ₹1.00" });
    }
    if (!customer?.contact && !customer?.email) {
      return res
        .status(400)
        .json({
          error: "Provide customer.contact (phone) or email for notifications",
        });
    }

    const pl = await rzp.paymentLink.create({
      amount: paise,
      currency: "INR",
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

    // Infer user & store here too
    const inferredUserId = inferUserId({
      bodyUserId: userId,
      reqUser: req.user,
      snapshot: checkoutSnapshot,
    });
    const inferredStoreIds = inferStoreIds({
      bodyStoreIds: storeIds,
      snapshot: checkoutSnapshot,
    });

    await Payment.create({
      userId: inferredUserId || null,
      storeIds: inferredStoreIds || [],
      amount: pl.amount,
      currency: "INR",
      receipt: pl.id,
      status: "created",
      paymentLinkId: pl.id,
      paymentLinkStatus: pl.status,
      paymentMode: "legacy", // Payment links currently use platform mode
      checkoutSnapshot,
      notes,
      paymentMethod: derivedBusinessMethod,
    });

    return res.json({ id: pl.id, short_url: pl.short_url, status: pl.status });
  } catch (err) {
    if (err.code === "RAZORPAY_KEYS_MISSING") {
      return res
        .status(503)
        .json({
          onlinePayments: false,
          reason: "Razorpay keys not configured",
        });
    }
    console.error("payment-link error:", err);
    return res.status(500).json({ error: "Failed to create payment link" });
  }
};

// POST /api/payments/verify
exports.verify = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
      req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ verified: false, error: "missing_fields" });
    }

    let payment = await Payment.findOne({ razorpay_order_id });
    let usedOAuth = false;
    let secret;

    // If payment not found, it might be an OAuth payment going directly to vendor account
    // Try to verify signature first, then create Payment record
    if (!payment) {
      console.log("[verify] Payment record not found, attempting OAuth verification for direct vendor payment");

      // For OAuth payments, try OAuth account's webhook secret first
      // The public token is: rzp_live_oauth_RbXHUWxTptpqav
      // We'll try the OAuth client secret or fallback to platform secret
      secret = process.env.RZP_OAUTH_CLIENT_SECRET || process.env.RAZORPAY_KEY_SECRET;

      if (!secret) {
        return res.status(500).json({
          verified: false,
          error: "oauth_secret_missing",
          message: "No secret available for OAuth payment verification"
        });
      }

      // Verify signature
      const expected = crypto
        .createHmac("sha256", secret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");

      const verified = expected === razorpay_signature;

      if (!verified) {
        console.error("[verify] Signature verification failed for OAuth payment");
        return res.status(200).json({
          verified: false,
          error: "signature_verification_failed",
          debug: {
            expected,
            received: razorpay_signature,
            hasSecret: !!secret
          }
        });
      }

      // Signature is valid - fetch order details from Razorpay to create Payment record
      // IMPORTANT: We need to retrieve the OAuth access token from the database instead of using hardcoded tokens
      // The token is stored per business in the Partners model and retrieved via getOAuthAuthForBusiness()

      // Try to get businessId from request body/query first, otherwise we'll fetch it from order notes
      let businessIdForToken = req.body?.businessId || req.query?.businessId;
      let oauthAuth = null;
      let ACCESS_TOKEN = null;

      // If businessId is available, try to get OAuth token from database
      if (businessIdForToken) {
        oauthAuth = await getOAuthAuthForBusiness(toObjectId(businessIdForToken));
        if (oauthAuth?.accessToken) {
          ACCESS_TOKEN = oauthAuth.accessToken;
          console.log("[verify] Using OAuth token from database for business:", businessIdForToken);
        }
      }

      // If no token yet, try to fetch order with platform credentials first to get businessId from notes
      // Then retry with proper OAuth token
      // Note: This approach works if the order was created with platform keys or if businessId is in notes
      // For pure OAuth orders without businessId in notes, we fall back to platform credentials (may fail)
      if (!ACCESS_TOKEN) {
        // Try with platform secret as fallback (for orders that might be platform orders)
        const platformSecret = process.env.RAZORPAY_KEY_SECRET;
        if (platformSecret) {
          // Use Basic Auth with platform credentials
          const platformKeyId = process.env.RAZORPAY_KEY_ID;
          const basicAuth = Buffer.from(`${platformKeyId}:${platformSecret}`).toString('base64');

          try {
            const orderRes = await fetch(`https://api.razorpay.com/v1/orders/${razorpay_order_id}`, {
              headers: {
                Authorization: `Basic ${basicAuth}`,
              },
            });

            if (orderRes.ok) {
              const tempOrderData = await orderRes.json();
              const tempNotes = tempOrderData.notes || {};
              const tempBusinessId = tempNotes.businessId ? toObjectId(tempNotes.businessId) : null;

              // If we found businessId, try to get OAuth token
              if (tempBusinessId) {
                oauthAuth = await getOAuthAuthForBusiness(tempBusinessId);
                if (oauthAuth?.accessToken) {
                  ACCESS_TOKEN = oauthAuth.accessToken;
                  businessIdForToken = tempBusinessId;
                  console.log("[verify] Retrieved businessId from order notes, using OAuth token for business:", tempBusinessId);
                }
              }
            }
          } catch (tempErr) {
            console.warn("[verify] Failed to fetch order with platform credentials to get businessId:", tempErr.message);
          }
        }
      }

      // If still no OAuth token, we'll need to use platform credentials or fail
      if (!ACCESS_TOKEN) {
        console.warn("[verify] No OAuth token available, attempting with platform credentials");
        const platformSecret = process.env.RAZORPAY_KEY_SECRET;
        const platformKeyId = process.env.RAZORPAY_KEY_ID;
        if (!platformKeyId || !platformSecret) {
          return res.status(500).json({
            verified: false,
            error: "no_credentials_available",
            message: "Signature verified but no credentials available to fetch order details"
          });
        }
        const basicAuth = Buffer.from(`${platformKeyId}:${platformSecret}`).toString('base64');
        ACCESS_TOKEN = `Basic ${basicAuth}`;
      }

      try {
        // Fetch order details from Razorpay
        const orderRes = await fetch(`https://api.razorpay.com/v1/orders/${razorpay_order_id}`, {
          headers: {
            Authorization: ACCESS_TOKEN.startsWith('Basic ') ? ACCESS_TOKEN : `Bearer ${ACCESS_TOKEN}`,
          },
        });

        if (!orderRes.ok) {
          console.error("[verify] Failed to fetch order from Razorpay:", await orderRes.text());
          return res.status(500).json({
            verified: false,
            error: "failed_to_fetch_order",
            message: "Signature verified but could not fetch order details"
          });
        }

        const orderData = await orderRes.json();

        // Fetch payment details
        const paymentRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
          headers: {
            Authorization: ACCESS_TOKEN.startsWith('Basic ') ? ACCESS_TOKEN : `Bearer ${ACCESS_TOKEN}`,
          },
        });

        const paymentData = paymentRes.ok ? await paymentRes.json() : null;

        // Extract userId and other info from order notes (frontend may have stored them)
        const notes = orderData.notes || {};
        const userIdFromNotes = notes.userId ? toObjectId(notes.userId) : null;
        const storeIdsFromNotes = notes.storeIds ? (Array.isArray(notes.storeIds) ? notes.storeIds.map(id => toObjectId(id)).filter(Boolean) : [toObjectId(notes.storeIds)].filter(Boolean)) : [];
        const businessIdFromNotes = notes.businessId ? toObjectId(notes.businessId) : null;

        // Try to reconstruct checkoutSnapshot from notes
        let reconstructedCheckoutSnapshot = {};
        if (notes.checkoutSnapshot) {
          try {
            if (typeof notes.checkoutSnapshot === 'string') {
              reconstructedCheckoutSnapshot = JSON.parse(notes.checkoutSnapshot);
            } else if (typeof notes.checkoutSnapshot === 'object') {
              reconstructedCheckoutSnapshot = notes.checkoutSnapshot;
            }
          } catch (e) {
            console.warn("[verify] Failed to parse checkoutSnapshot from notes:", e);
          }
        }

        // If checkoutSnapshot is not in notes, try to reconstruct minimal version from available data
        if (!reconstructedCheckoutSnapshot || Object.keys(reconstructedCheckoutSnapshot).length === 0) {
          reconstructedCheckoutSnapshot = {
            ...notes,
            userId: userIdFromNotes,
            restaurantId: storeIdsFromNotes[0] || businessIdFromNotes,
            totalAmount: orderData.amount ? fromPaise(orderData.amount) : 0,
          };
        }

        // Try to infer userId from notes (which might contain checkoutSnapshot)
        const inferredUserId = inferUserId({
          bodyUserId: userIdFromNotes,
          reqUser: null,
          snapshot: reconstructedCheckoutSnapshot,
        });

        // Try to infer storeIds from notes
        const inferredStoreIds = inferStoreIds({
          bodyStoreIds: storeIdsFromNotes,
          snapshot: reconstructedCheckoutSnapshot,
        });

        // Create Payment record with extracted info
        payment = await Payment.create({
          userId: inferredUserId || null,
          storeIds: inferredStoreIds || [],
          businessId: businessIdFromNotes || (inferredStoreIds && inferredStoreIds.length > 0 ? inferredStoreIds[0] : null),
          razorpay_order_id: orderData.id,
          razorpay_payment_id: razorpay_payment_id,
          razorpay_signature: razorpay_signature,
          amount: orderData.amount,
          currency: orderData.currency || "INR",
          receipt: orderData.receipt || orderData.id,
          status: "paid",
          paymentMode: "oauth",
          ...(paymentData && {
            method: paymentData.method,
            email: paymentData.email,
            contact: paymentData.contact,
            vpa: paymentData.vpa,
            card: paymentData.card ? {
              network: paymentData.card.network,
              last4: paymentData.card.last4,
              type: paymentData.card.type,
              issuer: paymentData.card.issuer,
            } : undefined,
          }),
          notes: notes,
          checkoutSnapshot: reconstructedCheckoutSnapshot, // Use reconstructed checkoutSnapshot
        });

        console.log("[verify] Created Payment record for OAuth payment with checkoutSnapshot:", {
          paymentId: payment._id,
          hasCheckoutSnapshot: !!payment.checkoutSnapshot && Object.keys(payment.checkoutSnapshot).length > 0,
          hasItems: !!payment.checkoutSnapshot?.items && payment.checkoutSnapshot.items.length > 0,
          userId: payment.userId,
        });

        usedOAuth = true;
        console.log("[verify] Created Payment record for OAuth payment:", payment._id);
      } catch (createErr) {
        console.error("[verify] Error creating Payment record:", createErr);
        return res.status(500).json({
          verified: false,
          error: "failed_to_create_payment_record",
          message: "Signature verified but could not create payment record"
        });
      }
    } else {
      // Payment record exists - use stored paymentMode
      usedOAuth = payment.paymentMode === "oauth";
    }

    // If payment already existed (not just created), verify signature now
    // We track if we already verified by checking if secret was set during payment creation
    if (!secret) {
      // Payment existed, determine secret based on paymentMode
      if (usedOAuth) {
        secret = process.env.RZP_OAUTH_CLIENT_SECRET || process.env.RAZORPAY_KEY_SECRET;
        console.log("[verify] OAuth payment detected (mode: oauth), using secret for verification");
      } else {
        secret = process.env.RAZORPAY_KEY_SECRET;
        console.log("[verify] Platform payment detected (mode: " + (payment.paymentMode || "legacy") + "), using platform secret");
      }

      if (!secret) {
        console.error("[verify] No secret available for signature verification");
        return res.status(500).json({
          verified: false,
          error: usedOAuth ? "oauth_secret_missing" : "missing_key_secret",
        });
      }

      const expected = crypto
        .createHmac("sha256", secret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");

      console.log("[verify] Signature verification details:", {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        expected,
        usedOAuth,
        secretLength: secret?.length,
        match: expected === razorpay_signature
      });

      const verified = expected === razorpay_signature;
      if (!verified) {
        console.error("[verify] Signature mismatch");
        return res.status(200).json({
          verified: false,
          debug: {
            expected,
            received: razorpay_signature,
            usedOAuth,
            hasSecret: !!secret
          }
        });
      }
    }

    payment.status = "paid";
    payment.razorpay_payment_id = razorpay_payment_id;
    payment.razorpay_signature = razorpay_signature;

    // Ensure userId is set using inferUserId helper - try multiple sources
    const inferredUserId = inferUserId({
      bodyUserId: null,
      reqUser: req.user,
      snapshot: payment.checkoutSnapshot,
    });

    // Also check notes for userId as fallback
    if (!inferredUserId && payment.notes?.userId) {
      const userIdFromNotes = toObjectId(payment.notes.userId);
      if (userIdFromNotes) {
        payment.userId = userIdFromNotes;
        console.log("[verify] Set userId from notes:", userIdFromNotes);
      }
    } else if (inferredUserId && !payment.userId) {
      payment.userId = inferredUserId;
      console.log("[verify] Set userId from inference:", inferredUserId);
    }

    // Final validation - userId is critical for order creation
    if (!payment.userId) {
      console.error("[verify] CRITICAL: No userId available after all attempts", {
        paymentId: payment._id,
        hasCheckoutSnapshot: !!payment.checkoutSnapshot,
        hasNotes: !!payment.notes,
        reqUser: req.user?._id,
      });
    }

    // If checkoutSnapshot is missing or incomplete, try to reconstruct from notes
    if (!payment.checkoutSnapshot || Object.keys(payment.checkoutSnapshot).length === 0) {
      const notes = payment.notes || {};
      // Try to parse checkoutSnapshot from notes if it was stored as string
      if (notes.checkoutSnapshot && typeof notes.checkoutSnapshot === 'string') {
        try {
          payment.checkoutSnapshot = JSON.parse(notes.checkoutSnapshot);
          console.log("[verify] Reconstructed checkoutSnapshot from notes string");
        } catch (e) {
          console.warn("[verify] Failed to parse checkoutSnapshot from notes:", e);
        }
      } else if (notes.checkoutSnapshot && typeof notes.checkoutSnapshot === 'object') {
        payment.checkoutSnapshot = notes.checkoutSnapshot;
        console.log("[verify] Reconstructed checkoutSnapshot from notes object");
      } else {
        // Last resort: try to build minimal checkoutSnapshot from available data
        console.warn("[verify] No checkoutSnapshot in notes, attempting to build minimal version from payment data");
        payment.checkoutSnapshot = {
          userId: payment.userId,
          restaurantId: payment.storeIds && payment.storeIds.length > 0 ? payment.storeIds[0] : null,
          totalAmount: fromPaise(payment.amount),
          ...notes, // Include any other data from notes
        };
      }
    }

    await payment.save();

    // Fetch business details if businessId exists
    let businessName = null;
    if (payment.businessId) {
      try {
        const business = await Business.findById(payment.businessId).select('name').lean();
        if (business) {
          businessName = business.name;
        }
      } catch (err) {
        console.error("Error fetching business in verify:", err);
      }
    }

    // Ensure paymentMethod is set correctly for online payments
    let businessPaymentMethod = coercePaymentMethod(
      payment.paymentMethod,
      payment?.checkoutSnapshot?.orderType
    );
    // If paymentMethod is not valid, default to online payment method based on orderType
    if (!businessPaymentMethod || !payment.paymentMethod) {
      const orderType = payment?.checkoutSnapshot?.orderType || "delivery";
      businessPaymentMethod = derivePaymentMethod(orderType);
    }

    const targetOrderId =
      payment?.notes?.platformOrderId ||
      payment?.checkoutSnapshot?.existingOrderId ||
      null;

    if (targetOrderId) {
      console.log("[verify] Updating existing order:", targetOrderId);
      console.log("[verify] Setting paymentMethod to:", businessPaymentMethod);
      const updated = await Order.findByIdAndUpdate(
        targetOrderId,
        {
          $set: {
            paymentStatus: "COMPLETED",
            paymentMethod: businessPaymentMethod,
          },
        },
        { new: true }
      );
      if (!updated) {
        return res
          .status(404)
          .json({ verified: true, error: "target_order_not_found" });
      }

      // backfill missing fields from order
      await backfillPaymentFromOrder(payment, updated);

      if (
        !payment.appOrderId ||
        String(payment.appOrderId) !== String(targetOrderId)
      ) {
        payment.appOrderId = targetOrderId;
        await payment.save();
      }
      const io = req.app?.get?.("io");
      if (io) io.emit("orderStatusUpdate", updated);
      return res
        .status(200)
        .json({ verified: true, appOrderId: targetOrderId, paymentId: payment._id });
    }

    // create order from snapshot
    let appOrderId = payment.appOrderId;
    if (!appOrderId) {
      // Ensure we have a valid user ID before creating the order
      if (!payment.userId) {
        console.warn(
          "[verify] Cannot create order: No user ID found in payment record. Payment is verified but order creation skipped."
        );
        // Payment is verified, but we can't create order without userId
        // Return verified: true since payment itself is valid
        return res.status(200).json({
          verified: true,
          message: "Payment verified successfully, but order could not be created due to missing user information",
          paymentId: payment._id,
        });
      }

      // Check if checkoutSnapshot has enough data to create order
      if (!payment.checkoutSnapshot || Object.keys(payment.checkoutSnapshot).length === 0) {
        console.error("[verify] No checkoutSnapshot available to create order", {
          paymentId: payment._id,
          hasNotes: !!payment.notes,
          notesKeys: payment.notes ? Object.keys(payment.notes) : [],
          hasUserId: !!payment.userId,
        });
        return res.status(200).json({
          verified: true,
          message: "Payment verified successfully, but order could not be created due to missing order data",
          paymentId: payment._id,
        });
      }

      // Validate that checkoutSnapshot has minimum required fields
      if (!payment.checkoutSnapshot.items || !Array.isArray(payment.checkoutSnapshot.items) || payment.checkoutSnapshot.items.length === 0) {
        console.error("[verify] checkoutSnapshot missing items array", {
          paymentId: payment._id,
          hasItems: !!payment.checkoutSnapshot.items,
          itemsType: typeof payment.checkoutSnapshot.items,
        });
        return res.status(200).json({
          verified: true,
          message: "Payment verified successfully, but order could not be created due to missing order items",
          paymentId: payment._id,
        });
      }

      console.log("[verify] Creating order from checkoutSnapshot", {
        paymentId: payment._id,
        userId: payment.userId,
        hasItems: !!payment.checkoutSnapshot.items && payment.checkoutSnapshot.items.length > 0,
        itemsCount: payment.checkoutSnapshot.items?.length || 0,
        totalAmount: payment.checkoutSnapshot.totalAmount,
        restaurantId: payment.checkoutSnapshot.restaurantId,
      });

      try {
        let firstOrderDocId = null;
        const businessGroups = Array.isArray(payment.checkoutSnapshot.businessGroups) ? payment.checkoutSnapshot.businessGroups : null;
        const io = req.app?.get?.("io");

        if (businessGroups && businessGroups.length > 1) {
          console.log("[verify] MULTI-STORE: creating", businessGroups.length, "orders");

          const totalStores = businessGroups.length;
          const batchId = payment.checkoutSnapshot?.batchId
            || `BATCH-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

          const createdOrderIds = [];

          for (let i = 0; i < businessGroups.length; i++) {
            const group = businessGroups[i];

            // Per-store financials — use group's OWN subtotal/delivery
            const groupSubtotal = Number(group.subtotal || group.subtotalAmount || 0)
              || group.items.reduce((s, it) => s + Number(it.totalPrice || it.lineTotal || 0), 0);
            const groupDelivery = payment.checkoutSnapshot?.orderType === 'delivery'
              ? Number(
                payment.checkoutSnapshot?.calculatedCharges?.perCartDelivery?.[group.businessId]
                ?? group.deliveryCharge
                ?? 0
              )
              : 0;
            const groupDiscount = Number(group.discountAmount || 0);
            const groupTax = Number(
              (payment.checkoutSnapshot?.calculatedCharges?.salesTax || 0) / totalStores
            );
            const groupTotal = groupSubtotal - groupDiscount + groupDelivery + groupTax;

            const groupSnapshot = {
              ...payment.checkoutSnapshot,
              // Override with this store's specific data
              items: group.items || [],
              subtotalAmount: groupSubtotal,
              discountAmount: groupDiscount,
              deliveryCharge: groupDelivery,
              salesTax: groupTax,
              totalAmount: groupTotal,
              businessId: group.businessId,
              restaurantId: group.businessId,
              restaurantName: group.businessName || group.restaurantName || '',
              batchId,
              batchMeta: {
                totalStores,
                storeIndex: i + 1,
                combinedTotal: payment.checkoutSnapshot?.totalAmount,
                batchId,
              },
            };

            const orderData = await mapSnapshotToOrderDoc(groupSnapshot, payment);
            const orderDoc = await Order.create(orderData);

            console.log(`[verify] MULTI-STORE order ${i + 1}/${totalStores} created:`, orderDoc._id, 'for store:', group.businessId);

            createdOrderIds.push(orderDoc._id);

            // Backfill orderId into multiStoreSplit.stores
            if (Array.isArray(payment.multiStoreSplit?.stores)) {
              const storeEntry = payment.multiStoreSplit.stores.find(
                s => String(s.storeId) === String(group.businessId)
                  || String(s.businessId) === String(group.businessId)
              );
              if (storeEntry) {
                storeEntry.orderId = orderDoc._id;
              }
            }

            if (!firstOrderDocId) {
              firstOrderDocId = orderDoc._id;
            }

            if (io) io.emit('newOrder', orderDoc);
          }

          // CRITICAL: Save all order IDs
          payment.appOrderId = firstOrderDocId;
          payment.appOrderIds = createdOrderIds;
          appOrderId = firstOrderDocId;

          payment.markModified('appOrderIds');
          payment.markModified('multiStoreSplit');

          // Save immediately so these aren't lost
          await payment.save();

          // Backfill from first order (for storeIds/userId etc.)
          const firstOrder = await Order.findById(firstOrderDocId);
          if (firstOrder) await backfillPaymentFromOrder(payment, firstOrder);

        } else {
          // Original Single-Store logic
          const orderData = await mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment);
          console.log("[verify] Attempting to create order with data:", {
            userId: orderData.user,
            restaurantId: orderData.restaurantId,
            itemsCount: orderData.items?.length || 0,
            totalAmount: orderData.totalAmount,
          });

          const orderDoc = await Order.create(orderData);
          payment.appOrderId = orderDoc._id;
          appOrderId = orderDoc._id;
          await backfillPaymentFromOrder(payment, orderDoc);

          if (io) io.emit("newOrder", orderDoc);
        }

        await payment.save();

        console.log("[verify] Order created successfully and saved", {
          orderId: appOrderId,
          paymentId: payment._id,
          appOrderId: payment.appOrderId,
        });
      } catch (orderErr) {
        console.error("[verify] Error creating order from checkoutSnapshot:", orderErr);
        return res.status(200).json({
          verified: true,
          message: "Payment verified successfully, but order creation failed",
          error: orderErr.message,
          paymentId: payment._id,
        });
      }
    }

    return res.status(200).json({
      verified: true,
      appOrderId,
      appOrderIds: payment.appOrderIds?.length > 0 ? payment.appOrderIds : (appOrderId ? [appOrderId] : []),
      isMultiStore: (payment.appOrderIds?.length || 0) > 1,
      paymentId: payment._id,
    });
  } catch (err) {
    console.error("verify error:", err);
    return res.status(500).json({ verified: false, error: "server_error" });
  }
};

// POST /api/payments/webhook
exports.webhook = async (req, res) => {
  const webhookStartTime = Date.now();
  try {
    console.log("[WEBHOOK] ========== Webhook received ==========");
    console.log("[WEBHOOK] Timestamp:", new Date().toISOString());
    console.log("[WEBHOOK] Headers:", {
      signature: req.headers["x-razorpay-signature"] ? "present" : "missing",
      contentType: req.headers["content-type"],
    });

    const signature = req.headers["x-razorpay-signature"];
    const rawBody =
      req.body instanceof Buffer
        ? req.body
        : Buffer.from(JSON.stringify(req.body));

    const ok = verifyWebhookSignature(
      rawBody,
      signature,
      process.env.RAZORPAY_WEBHOOK_SECRET
    );

    if (!ok) {
      console.error("[WEBHOOK] ❌ Invalid signature - rejecting webhook");
      return res.status(400).send("Invalid signature");
    }

    console.log("[WEBHOOK] ✅ Signature verified successfully");

    const evt = JSON.parse(rawBody.toString("utf8"));
    const event = evt.event;

    console.log("[WEBHOOK] Event type:", event);
    console.log("[WEBHOOK] Event payload keys:", Object.keys(evt.payload || {}));

    // payment.captured / order.paid
    if (event === "payment.captured" || event === "order.paid") {
      console.log("[WEBHOOK] Processing payment.captured or order.paid event");
      const pay = evt?.payload?.payment?.entity;
      const orderId = pay?.order_id || evt?.payload?.order?.entity?.id;

      console.log("[WEBHOOK] Razorpay Order ID:", orderId);
      console.log("[WEBHOOK] Payment ID:", pay?.id);
      console.log("[WEBHOOK] Payment method:", pay?.method);
      console.log("[WEBHOOK] Payment amount:", pay?.amount);
      console.log("[WEBHOOK] Payment status:", pay?.status);

      if (orderId) {
        // Extract payment breakdown from payment entity
        // Razorpay returns amounts in paise, convert to rupees
        const netInPaise = pay?.amount_settled || pay?.net || 0;
        const netAmount = netInPaise / 100; // Convert paise to rupees

        const taxInPaise = pay?.tax || 0;
        const taxAmount = taxInPaise / 100; // Convert paise to rupees

        const feeInPaise = pay?.fee || 0;
        const feeAmount = feeInPaise / 100; // Convert paise to rupees

        // Log payment breakdown for debugging
        console.log("[WEBHOOK] Payment breakdown from Razorpay:", {
          amount: pay?.amount, // Total amount in paise
          amount_settled: pay?.amount_settled, // Net amount after fees
          net: pay?.net, // Alternative net field
          fee: pay?.fee, // Platform fee in paise
          tax: pay?.tax, // Tax in paise
          calculatedNet: netInPaise,
          calculatedFee: feeInPaise,
          calculatedTax: taxInPaise,
          inRupees: {
            amount: (pay?.amount || 0) / 100,
            net: netAmount,
            fee: feeAmount,
            tax: taxAmount,
          }
        });

        // Extract transfers if available
        const transfers = pay?.transfers || [];

        console.log("[WEBHOOK] Looking up payment record for order:", orderId);
        const payment = await Payment.findOneAndUpdate(
          { razorpay_order_id: orderId },
          {
            $set: {
              status: "paid",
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
                // Store payment breakdown (net, tax, fee)
                net: netInPaise,
                netAmount: netAmount,
                tax: taxInPaise,
                taxAmount: taxAmount,
                fee: feeInPaise,
                feeAmount: feeAmount,
                // Store transfers if available
                ...(transfers.length > 0 && {
                  transfers: transfers.map((t) => ({
                    account: t.account,
                    amount: t.amount,
                    currency: t.currency || 'INR',
                    notes: t.notes || {},
                    on_hold: t.on_hold || false,
                    on_hold_until: t.on_hold_until || null,
                    transfer_id: t.id || t.transfer_id || null,
                    status: t.status || 'pending',
                  })),
                }),
              }),
            },
          },
          { new: true }
        );

        if (payment) {
          console.log("[WEBHOOK] ✅ Payment record found/updated:", payment._id);
          console.log("[WEBHOOK] Payment record status:", payment.status);
          console.log("[WEBHOOK] Payment method from record:", payment.method);
          console.log("[WEBHOOK] Has checkoutSnapshot:", !!payment.checkoutSnapshot);
          console.log("[WEBHOOK] Has appOrderId:", !!payment.appOrderId);
          const businessPaymentMethod = coercePaymentMethod(
            payment.paymentMethod,
            payment?.checkoutSnapshot?.orderType
          );

          const targetOrderId =
            payment?.notes?.platformOrderId ||
            payment?.checkoutSnapshot?.existingOrderId ||
            null;

          if (targetOrderId) {
            console.log("[WEBHOOK] Updating existing order:", targetOrderId);
            console.log("[WEBHOOK] Setting paymentMethod to:", businessPaymentMethod);
            const updated = await Order.findByIdAndUpdate(
              targetOrderId,
              {
                $set: {
                  paymentStatus: "COMPLETED",
                  paymentMethod: businessPaymentMethod,
                },
              },
              { new: true }
            );
            if (updated) {
              console.log("[WEBHOOK] ✅ Order updated successfully");
              console.log("[WEBHOOK] Order paymentMethod:", updated.paymentMethod);
              console.log("[WEBHOOK] Order paymentStatus:", updated.paymentStatus);
              // backfill id fields
              await backfillPaymentFromOrder(payment, updated);

              const io = req.app?.get?.("io");
              if (io) io.emit("orderStatusUpdate", updated);
              console.log("[WEBHOOK] Emitted orderStatusUpdate socket event");

              if (
                !payment.appOrderId ||
                String(payment.appOrderId) !== String(targetOrderId)
              ) {
                payment.appOrderId = targetOrderId;
                await payment.save();
              }
            } else {
              console.error("[WEBHOOK] ❌ Failed to update order:", targetOrderId);
            }
          } else if (!payment.appOrderId) {
            if (!payment.userId) {
              console.error('[WEBHOOK] No userId on payment, skipping order creation');
            } else {
              const wbGroups = Array.isArray(payment.checkoutSnapshot?.businessGroups)
                ? payment.checkoutSnapshot.businessGroups
                : null;

              if (wbGroups && wbGroups.length > 1) {
                // ── Multi-store webhook order creation
                console.log('[WEBHOOK] MULTI-STORE order creation for', wbGroups.length, 'stores');

                const totalStores = wbGroups.length;
                const batchId = payment.checkoutSnapshot?.batchId
                  || `BATCH-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                const createdOrderIds = [];
                let firstOrderDocId = null;

                for (let i = 0; i < wbGroups.length; i++) {
                  const group = wbGroups[i];

                  const groupSubtotal = Number(group.subtotal || group.subtotalAmount
                    || group.items?.reduce((s, it) => s + Number(it.totalPrice || 0), 0) || 0);
                  const groupDelivery = payment.checkoutSnapshot?.orderType === 'delivery'
                    ? Number(payment.checkoutSnapshot?.calculatedCharges?.perCartDelivery?.[group.businessId]
                      ?? group.deliveryCharge ?? 30)
                    : 0;
                  const groupDiscount = Number(group.discountAmount || 0);
                  const groupTax = Number((payment.checkoutSnapshot?.calculatedCharges?.salesTax || 0) / totalStores);
                  const groupTotal = groupSubtotal - groupDiscount + groupDelivery + groupTax;

                  const groupSnapshot = {
                    ...payment.checkoutSnapshot,
                    items: group.items || [],
                    subtotalAmount: groupSubtotal,
                    discountAmount: groupDiscount,
                    deliveryCharge: groupDelivery,
                    salesTax: groupTax,
                    totalAmount: groupTotal,
                    businessId: group.businessId,
                    restaurantId: group.businessId,
                    restaurantName: group.businessName || group.restaurantName,
                    batchId,
                    batchMeta: {
                      totalStores,
                      storeIndex: i + 1,
                      combinedTotal: payment.checkoutSnapshot?.totalAmount,
                    },
                  };

                  const orderDoc = await Order.create(
                    await mapSnapshotToOrderDoc(groupSnapshot, payment)
                  );

                  createdOrderIds.push(orderDoc._id);

                  // ── Backfill orderId into multiStoreSplit.stores
                  if (payment.multiStoreSplit?.isSplit && Array.isArray(payment.multiStoreSplit.stores)) {
                    const storeEntry = payment.multiStoreSplit.stores.find(
                      s => String(s.storeId) === String(group.businessId)
                    );
                    if (storeEntry) storeEntry.orderId = orderDoc._id;
                  }

                  if (!firstOrderDocId) {
                    firstOrderDocId = orderDoc._id;
                    await backfillPaymentFromOrder(payment, orderDoc);
                  }

                  const io = req.app?.get?.("io");
                  if (io) io.emit('newOrder', orderDoc);
                }

                payment.appOrderId = firstOrderDocId;
                payment.appOrderIds = createdOrderIds;
                payment.markModified('multiStoreSplit');
                payment.markModified('appOrderIds');

              } else {
                // ── Single store webhook order creation (original)
                const orderDoc = await Order.create(
                  await mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment)
                );
                payment.appOrderId = orderDoc._id;
                payment.appOrderIds = [orderDoc._id];
                await backfillPaymentFromOrder(payment, orderDoc);
                const io = req.app?.get?.("io");
                if (io) io.emit('newOrder', orderDoc);
              }

              await payment.save();
            }
          } else {
            console.log("[WEBHOOK] Order already exists (appOrderId):", payment.appOrderId);
          }

          // If we didn't pre-attach transfers, create them now from the captured payment
          if (payment?.razorpay_payment_id) {
            await ensureTransfersAfterCapture(payment);
          }
        } else {
          console.error("[WEBHOOK] ❌ Payment record not found for order:", orderId);
        }
      } else {
        console.error("[WEBHOOK] ❌ No order ID found in webhook payload");
      }
    }

    // payment_link.paid
    if (event === "payment_link.paid") {
      const link = evt?.payload?.payment_link?.entity;
      const pay = evt?.payload?.payment?.entity; // Payment entity might be included

      if (link?.id) {
        // Extract payment breakdown if payment entity is available
        let updateData = { status: "paid", paymentLinkStatus: link.status };

        if (pay) {
          // Extract payment breakdown from payment entity
          const netInPaise = pay?.amount_settled || pay?.net || 0;
          const netAmount = netInPaise / 100;
          const taxInPaise = pay?.tax || 0;
          const taxAmount = taxInPaise / 100;
          const feeInPaise = pay?.fee || 0;
          const feeAmount = feeInPaise / 100;
          const transfers = pay?.transfers || [];

          updateData = {
            ...updateData,
            razorpay_payment_id: pay.id,
            method: pay.method,
            net: netInPaise,
            netAmount: netAmount,
            tax: taxInPaise,
            taxAmount: taxAmount,
            fee: feeInPaise,
            feeAmount: feeAmount,
            ...(transfers.length > 0 && {
              transfers: transfers.map((t) => ({
                account: t.account,
                amount: t.amount,
                currency: t.currency || 'INR',
                notes: t.notes || {},
                on_hold: t.on_hold || false,
                on_hold_until: t.on_hold_until || null,
                transfer_id: t.id || t.transfer_id || null,
                status: t.status || 'pending',
              })),
            }),
          };
        }

        const payment = await Payment.findOneAndUpdate(
          { paymentLinkId: link.id },
          { $set: updateData },
          { new: true }
        );

        if (payment) {
          const businessPaymentMethod = coercePaymentMethod(
            payment.paymentMethod,
            payment?.checkoutSnapshot?.orderType
          );

          const targetOrderId =
            payment?.notes?.platformOrderId ||
            payment?.checkoutSnapshot?.existingOrderId ||
            null;

          if (targetOrderId) {
            const updated = await Order.findByIdAndUpdate(
              targetOrderId,
              {
                $set: {
                  paymentStatus: "COMPLETED",
                  paymentMethod: businessPaymentMethod,
                },
              },
              { new: true }
            );
            if (updated) {
              await backfillPaymentFromOrder(payment, updated);

              const io = req.app?.get?.("io");
              if (io) io.emit("orderStatusUpdate", updated);

              if (
                !payment.appOrderId ||
                String(payment.appOrderId) !== String(targetOrderId)
              ) {
                payment.appOrderId = targetOrderId;
                await payment.save();
              }
            }
          } else if (!payment.appOrderId) {
            // Ensure we have a valid user ID before creating the order
            if (!payment.userId) {
              console.error(
                "Webhook payment_link: Cannot create order: No user ID found in payment record"
              );
            } else {
              const orderDoc = await Order.create(
                await mapSnapshotToOrderDoc(payment.checkoutSnapshot, payment)
              );
              payment.appOrderId = orderDoc._id;
              await backfillPaymentFromOrder(payment, orderDoc);
              await payment.save();
              const io = req.app?.get?.("io");
              if (io) io.emit("newOrder", orderDoc);
            }
          }

          // Payment link path usually doesn't include pre-attached transfers → ensure now
          if (payment?.razorpay_payment_id) {
            await ensureTransfersAfterCapture(payment);
          }
        }
      }
    }

    // payment.failed
    if (event === "payment.failed") {
      const pay = evt?.payload?.payment?.entity;
      if (pay?.order_id) {
        await Payment.findOneAndUpdate(
          { razorpay_order_id: pay.order_id },
          { $set: { status: "failed", razorpay_payment_id: pay.id } }
        );
      }
    }

    // transfer status updates
    if (event === "transfer.processed" || event === "transfer.failed") {
      const tr = evt?.payload?.transfer?.entity;
      if (tr?.id) {
        // 1) Try by transfer_id
        let payment = await Payment.findOne({ "transfers.transfer_id": tr.id });

        // 2) Fallback: try by source payment id if present
        const sourcePayId =
          tr.source_id ||
          tr.source ||
          tr.payment_id ||
          (tr.source && tr.source.id);
        if (!payment && sourcePayId) {
          payment = await Payment.findOne({ razorpay_payment_id: sourcePayId });
        }

        if (payment) {
          let updated = false;

          payment.transfers = payment.transfers.map((t) => {
            if (t.transfer_id === tr.id) {
              updated = true;
              return { ...t.toObject(), status: tr.status };
            }
            if (
              !t.transfer_id &&
              t.account === tr.account &&
              Number(t.amount) === Number(tr.amount)
            ) {
              updated = true;
              return {
                ...t.toObject(),
                transfer_id: tr.id,
                status: tr.status,
                currency: tr.currency || t.currency,
                notes: tr.notes || t.notes,
                on_hold: tr.on_hold ?? t.on_hold,
                on_hold_until: tr.on_hold_until ?? t.on_hold_until,
              };
            }
            return t;
          });

          // ── Update matching store entry in multiStoreSplit
          if (payment.multiStoreSplit?.isSplit && Array.isArray(payment.multiStoreSplit.stores)) {
            const storeEntry = payment.multiStoreSplit.stores.find(
              s => s.linkedAccountId === tr.account
            );
            if (storeEntry) {
              storeEntry.transferId = tr.id || storeEntry.transferId;
              storeEntry.transferStatus = tr.status; // 'processed' or 'failed'
              payment.markModified('multiStoreSplit');
              updated = true;
            }
          }

          if (updated) await payment.save();
        }
      }
    }

    // payment.settled or settlement.processed - Update payment status when settlement is completed
    if (event === "payment.settled" || event === "settlement.processed") {
      const pay = evt?.payload?.payment?.entity;
      const settlement = evt?.payload?.settlement?.entity;

      // Extract settled date from settlement entity or payment entity
      let settledDate = new Date();
      if (settlement?.created_at) {
        // Razorpay timestamps are usually in seconds
        settledDate = new Date(settlement.created_at * 1000);
      } else if (settlement?.settled_at) {
        settledDate = new Date(settlement.settled_at * 1000);
      } else if (pay?.settled_at) {
        settledDate = new Date(pay.settled_at * 1000);
      }

      if (pay?.id) {
        const payment = await Payment.findOneAndUpdate(
          { razorpay_payment_id: pay.id },
          {
            $set: {
              status: "settled",
              settlementStatus: "settled",
              ...(settlement?.id && { settlementId: settlement.id }),
              settledAt: settledDate,
            },
          },
          { new: true }
        );

        if (payment) {
          console.log(`[Webhook] Payment settled: ${pay.id}, Settlement ID: ${settlement?.id || 'N/A'}, Settled At: ${settledDate}`);

          // Emit event if order exists
          if (payment.appOrderId) {
            const io = req.app?.get?.("io");
            if (io) {
              const order = await Order.findById(payment.appOrderId);
              if (order) {
                io.emit("orderStatusUpdate", order);
              }
            }
          }
        }
      }
    }

    // OAuth authorization revoked
    if (event === "account.app.authorization_revoked") {
      const accountId = evt?.account_id;
      if (accountId) {
        // Find and remove OAuth records for this account
        await RazorpayOAuth.findOneAndDelete({
          razorpay_account_id: accountId,
        });
        console.log(`[OAuth] Authorization revoked for account: ${accountId}`);
      }
    }

    const webhookDuration = Date.now() - webhookStartTime;
    console.log("[WEBHOOK] ✅ Webhook processed successfully");
    console.log("[WEBHOOK] Processing duration:", webhookDuration, "ms");
    console.log("[WEBHOOK] ========== Webhook completed ==========");
    return res.json({ received: true });
  } catch (err) {
    console.error("webhook error:", err);
    const webhookDuration = Date.now() - webhookStartTime;
    console.error("[WEBHOOK] ❌ Webhook error:", err);
    console.error("[WEBHOOK] Error stack:", err.stack);
    console.log("[WEBHOOK] Webhook processing duration:", webhookDuration, "ms");
    return res.status(500).send("Webhook error");
  }
};

/* ------------------------------- OAuth Handlers --------------------------------- */

// GET /api/razorpay/connect?businessId=...
exports.startOAuth = async (req, res) => {
  try {
    const businessId = String(req.query.businessId || "");
    if (!businessId) return res.status(400).send("businessId missing");

    // Get partner record with client_id from database
    const partner = await Partners.findOne({ businessId });
    if (!partner) {
      return res.status(404).json({
        error: "Partner request not found. Please submit a request first.",
      });
    }

    if (partner.status !== "approved" && partner.status !== "connected") {
      return res.status(400).json({
        error: `Request status is "${partner.status}". Please wait for approval.`,
      });
    }

    // Use business-specific client_id from database
    const clientId = partner.client_id;

    // Construct redirect URI from subdomain stored in database
    const subdomain = partner.subdomain;
    if (!subdomain) {
      return res.status(500).json({
        error: "Subdomain not found. Please contact admin.",
      });
    }

    // Construct redirect URI from subdomain
    // Format: https://api.shopatb2b.com/api/partners/razorpay/callback
    // For local: http://localhost:5000/api/partners/razorpay/callback
    const isProduction = process.env.NODE_ENV === 'production';
    const apiBaseUrl = isProduction
      ? (process.env.API_BASE_URL || "https://api.shopatb2b.com")
      : (process.env.API_BASE_URL || "http://localhost:5000");
    const redirectUri = `${apiBaseUrl}/api/partners/razorpay/callback`;

    if (!clientId || !redirectUri) {
      return res.status(500).json({
        error: "Razorpay OAuth configuration missing. Please contact admin.",
      });
    }

    const state = putState(businessId);
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "read_write",
      state,
    });

    return res.redirect(
      `https://auth.razorpay.com/authorize?${params.toString()}`
    );
  } catch (e) {
    console.error("startOAuth error", e);
    return res.status(500).send("Unable to start OAuth");
  }
};

// GET /api/razorpay/callback?code=...&state=...
exports.oauthCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state) return res.status(400).send("missing code/state");

    const businessId = takeState(String(state));
    if (!businessId) return res.status(400).send("invalid state");

    // Get partner record with client_id and client_secret from database
    const partner = await Partners.findOne({ businessId });
    if (!partner) {
      return res.status(404).json({
        error: "Partner request not found. Please submit a request first.",
      });
    }

    if (partner.status !== "approved" && partner.status !== "connected") {
      return res.status(400).json({
        error: `Request status is "${partner.status}". Please wait for approval.`,
      });
    }

    // Use business-specific client_id and client_secret from database
    const clientId = partner.client_id;
    const clientSecret = partner.client_secret;

    // Construct redirect URI from subdomain stored in database
    const subdomain = partner.subdomain;
    if (!subdomain) {
      return res.status(500).json({
        error: "Subdomain not found. Please contact admin.",
      });
    }

    // Construct redirect URI from subdomain
    // Format: https://api.shopatb2b.com/api/partners/razorpay/callback
    // For local: http://localhost:5000/api/partners/razorpay/callback
    const isProduction = process.env.NODE_ENV === 'production';
    const apiBaseUrl = isProduction
      ? (process.env.API_BASE_URL || "https://api.shopatb2b.com")
      : (process.env.API_BASE_URL || "http://localhost:5000");
    const redirectUri = `${apiBaseUrl}/api/partners/razorpay/callback`;
    const mode = process.env.RZP_OAUTH_MODE || "test";

    if (!clientId || !clientSecret || !redirectUri) {
      return res.status(500).json({
        error: "Razorpay OAuth configuration missing. Please contact admin.",
      });
    }

    const body = {
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code: decodeURIComponent(String(code)),
      mode: mode,
    };

    const resp = await fetch("https://auth.razorpay.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      console.error("OAuth token exchange failed:", errTxt);
      return res.status(400).send("Token exchange failed");
    }

    const tok = await resp.json();
    const expiresAt = new Date(Date.now() + Number(tok.expires_in || 0) * 1000);

    // Get business details for app_name and app_id
    const business = await Business.findById(businessId).lean();

    // Update Partners model with tokens and set status to connected
    await Partners.findOneAndUpdate(
      { businessId },
      {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        public_token: tok.public_token, // Checkout key
        razorpay_account_id: tok.razorpay_account_id, // for audits
        scope: tok.scope,
        token_type: tok.token_type || "Bearer",
        expires_at: expiresAt,
        app_name: business?.name || null, // Store business name as app_name
        app_id: String(businessId), // Store business ID as app_id
        raw: tok,
        isConnected: true,
        status: "connected",
        connectedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    // Redirect to frontend success page
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
    return res.redirect(
      `${frontendUrl}/razorpay-partner?connected=true&businessId=${businessId}`
    );
  } catch (e) {
    console.error("oauthCallback error", e);
    return res.status(500).send("OAuth callback error");
  }
};

/* ---------------------------------- OAuth state --------------------------------- */
const STATE_STORE = new Map(); // state -> { businessId, exp }
const STATE_TTL_MS = 15 * 60 * 1000;
function putState(businessId) {
  const state = crypto.randomBytes(16).toString("hex");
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

/* ---------------------------- OAuth refresh helper ----------------------------- */
exports.getFreshAccessToken = async function getFreshAccessToken(businessId) {
  // Use Partners model instead of RazorpayOAuth
  const partnerController = require("./partnerController");
  return await partnerController.getFreshAccessToken(businessId);
};

/* ---------------------------- Hardcoded OAuth Token ----------------------------- */

// Helper function to initialize hardcoded OAuth token (for testing)
exports.initializeHardcodedOAuthToken = async (businessId) => {
  try {
    const hardcodedToken = {
      access_token:
        "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJSWWl1OWR6M21kNDdTeiIsImp0aSI6IlJiWEhVWDlWZW8xbnhKIiwiaWF0IjoxNzYyMjMxNTI3LCJuYmYiOjE3NjIyMzE1MjcsInN1YiI6IiIsImV4cCI6MTc3MDE4MDMyNywidXNlcl9pZCI6IlJZaXpVWVBDTnRCRlF2IiwibWVyY2hhbnRfaWQiOiJSWWl6Y0tmYUJvdkFjVCIsInNjb3BlcyI6WyJyZWFkX3dyaXRlIl0sImNvdW50cnlfY29kZSI6IklOIn0.VGCm664SbYaOTtRPevqvb1UzU101fJaq5fpcgyQ99Hy0WdlS9B8H8ha9zwrdeN_c-pafKRTrxg3ydgxBhFlQTQ",
      refresh_token:
        "def50200b071cc95d72724c2428c2ebd8468510a793ce6f1e1646ec248f67d778ba38b1c475660ccdfe27ad9266cf2e844207a2502daf93636c7e12fc9232871ab672e90b8959c9df25a51564dc80b766a17bbb7d80d4a04864ee7429da63459b09db4692aebefd7a14927d78347f3ad933c7c74aa34b4246c2afdd6e13919fcfce95054e29c94e3a8e63cba25cb57a3e47fb376bda359e659894d626186c6cc10cdccb3c6bc3de54fc5a30e337182783124dbaf552b57a59ef8d2a3c7c044421e83525d05659ec8cf920b97fa18b0b9e14094dd082fac8aa2f544b04ca47eb9ff03f4edd99f606b3aa3032e6973991cde17e94ee685bc",
      token_type: "Bearer",
      expires_in: 7948800,
      scope: "read_write",
      public_token: "rzp_live_oauth_RbXHUWxTptpqav",
      razorpay_account_id: "acc_RYizcKfaBovAcT",
    };

    const expiresAt = new Date(
      Date.now() + Number(hardcodedToken.expires_in || 0) * 1000
    );

    await RazorpayOAuth.findOneAndUpdate(
      { businessId },
      {
        access_token: hardcodedToken.access_token,
        refresh_token: hardcodedToken.refresh_token,
        public_token: hardcodedToken.public_token,
        razorpay_account_id: hardcodedToken.razorpay_account_id,
        scope: hardcodedToken.scope,
        token_type: hardcodedToken.token_type,
        expires_at: expiresAt,
        raw: hardcodedToken,
      },
      { upsert: true, new: true }
    );

    console.log(
      `Hardcoded OAuth token initialized for business: ${businessId}`
    );
    return true;
  } catch (error) {
    console.error("Error initializing hardcoded OAuth token:", error);
    return false;
  }
};

// POST /api/payments/oauth/init - Initialize hardcoded OAuth token for testing
exports.initOAuthToken = async (req, res) => {
  try {
    const { businessId, useProduction } = req.body || {};

    if (!businessId) {
      return res.status(400).json({ error: "businessId is required" });
    }

    // If useProduction is true, get existing OAuth token from database
    if (useProduction) {
      const existingOAuth = await RazorpayOAuth.findOne({ businessId }).lean();
      if (existingOAuth && existingOAuth.access_token) {
        return res.json({
          success: true,
          message: "Using existing production OAuth token",
          businessId,
          razorpayAccountId: existingOAuth.razorpay_account_id,
          publicToken: existingOAuth.public_token,
          accessToken: existingOAuth.access_token.substring(0, 50) + "...",
          expiresAt: existingOAuth.expires_at,
        });
      }
    }

    const initialized = await exports.initializeHardcodedOAuthToken(businessId);

    if (initialized) {
      return res.json({
        success: true,
        message: "OAuth token initialized successfully",
        businessId,
        razorpayAccountId: "acc_RYizcKfaBovAcT",
        publicToken: "rzp_live_oauth_RbXHUWxTptpqav",
        // mode: useProduction ? "production" : "test",
        mode: "production"
      });
    } else {
      return res
        .status(500)
        .json({ error: "Failed to initialize OAuth token" });
    }
  } catch (error) {
    console.error("initOAuthToken error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

// GET /api/payments/razorpay
// Fetch payments directly from Razorpay API using OAuth access token
exports.listRazorpayPayments = async (req, res) => {
  try {
    const {
      count = 50, // max 100 according to Razorpay docs
      skip = 0,
      from, // epoch seconds or ms or ISO; will normalize
      to,   // same as from
      status,
      method,
      order_id,
      include, // optional: "transfers" to fetch transfers per payment
    } = req.query || {};

    // Use hardcoded ACCESS_TOKEN as elsewhere in this controller (for now)
    // COMMENTED OUT: Razorpay token code - now using database endpoint instead
    // const ACCESS_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJSWWl1OWR6M21kNDdTeiIsImp0aSI6IlJiWEhVWDlWZW8xbnhKIiwiaWF0IjoxNzYyMjMxNTI3LCJuYmYiOjE3NjIyMzE1MjcsInN1YiI6IiIsImV4cCI6MTc3MDE4MDMyNywidXNlcl9pZCI6IlJZaXpVWVBDTnRCRlF2IiwibWVyY2hhbnRfaWQiOiJSWWl6Y0tmYUJvdkFjVCIsInNjb3BlcyI6WyJyZWFkX3dyaXRlIl0sImNvdW50cnlfY29kZSI6IklOIn0.VGCm664SbYaOTtRPevqvb1UzU101fJaq5fpcgyQ99Hy0WdlS9B8H8ha9zwrdeN_c-pafKRTrxg3ydgxBhFlQTQ";
    const ACCESS_TOKEN = null; // Disabled - using database endpoint instead

    // Return error if token is disabled (endpoint should use /api/payments/transactions instead)
    if (!ACCESS_TOKEN) {
      return res.status(503).json({
        error: "This endpoint is disabled. Please use /api/payments/transactions to fetch payments from database."
      });
    }

    const params = new URLSearchParams();
    const c = Math.min(Math.max(Number(count) || 50, 1), 100);
    const s = Math.max(Number(skip) || 0, 0);
    params.set("count", String(c));
    params.set("skip", String(s));

    function toEpochSeconds(v) {
      if (!v) return null;
      const n = Number(v);
      if (Number.isFinite(n)) {
        return Math.floor((n > 2_000_000_000 ? n / 1000 : n));
      }
      const d = new Date(String(v));
      if (isNaN(d.getTime())) return null;
      return Math.floor(d.getTime() / 1000);
    }

    const fromSec = toEpochSeconds(from);
    const toSec = toEpochSeconds(to);
    if (fromSec) params.set("from", String(fromSec));
    if (toSec) params.set("to", String(toSec));
    if (status) params.set("status", String(status));
    if (method) params.set("method", String(method));
    if (order_id) params.set("order_id", String(order_id));

    const url = `https://api.razorpay.com/v1/payments?${params.toString()}`;
    const r = await fetch(url, {
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
      },
    });

    if (!r.ok) {
      const t = await r.text();
      return res.status(r.status).json({ error: "razorpay_error", details: t });
    }

    const json = await r.json();
    let items = Array.isArray(json?.items) ? json.items : [];

    // Derive fee/tax/net and optionally fetch transfers
    const wantTransfers = String(include || "").split(",").includes("transfers");

    async function fetchTransfersFor(id) {
      try {
        const trRes = await fetch(`https://api.razorpay.com/v1/payments/${id}/transfers`, {
          headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
        });
        if (!trRes.ok) return [];
        const trJson = await trRes.json();
        const list = Array.isArray(trJson?.items) ? trJson.items : [];
        return list.map((t) => ({
          id: t.id,
          account: t.account,
          amount: t.amount,
          currency: t.currency,
          status: t.status,
          on_hold: t.on_hold,
          on_hold_until: t.on_hold_until,
          notes: t.notes || {},
        }));
      } catch (e) {
        return [];
      }
    }

    if (items.length) {
      const enriched = await Promise.all(
        items.map(async (p) => {
          const fee = Number(p.fee || 0);
          const tax = Number(p.tax || 0);
          const amount = Number(p.amount || 0);
          const net = Math.max(0, amount - fee - tax);
          let transfers = [];
          let transfersTotal = 0;
          if (wantTransfers && p.id) {
            transfers = await fetchTransfersFor(p.id);
            transfersTotal = transfers.reduce((s, t) => s + Number(t.amount || 0), 0);
          }
          return {
            ...p,
            _derived: {
              fee,
              tax,
              net,
              transfersTotal,
              hasTransfers: transfers.length > 0,
            },
            ...(wantTransfers ? { transfers } : {}),
          };
        })
      );
      items = enriched;
    }

    // Razorpay response typically: { entity: 'collection', count, items: [...] }
    return res.json({
      source: "razorpay",
      count: json?.count ?? items.length,
      items,
      skip: s,
      limit: c,
    });
  } catch (err) {
    console.error("listRazorpayPayments error:", err);
    return res.status(500).json({ error: "Failed to fetch Razorpay payments" });
  }
};

// GET /api/payments/transactions
// List transactions stored in the Payment collection with optional filters
exports.listTransactions = async (req, res) => {
  try {
    const {
      status,
      method,
      limit = 50,
      skip = 0,
      businessId: businessIdFromQuery, // Allow override from query, but default to user's business
      storeId,
      from, // ISO date or ms
      to,   // ISO date or ms
      include, // optional: "transfers" to include transfers in response
    } = req.query || {};

    const q = {};

    // Automatically get businessId from authenticated user if not provided in query
    let finalBusinessId = businessIdFromQuery;
    if (!finalBusinessId && req.user) {
      const userId = toObjectId(req.user.id || req.user._id);
      if (userId) {
        const business = await Business.findOne({ owner: userId }).select('_id').lean();
        if (business) {
          finalBusinessId = business._id;
        }
      }
    }

    // Filter by businessId (required - only show transactions for user's business)
    if (finalBusinessId) {
      q.businessId = toObjectId(finalBusinessId);
    } else {
      // If no businessId found and user is not admin, return empty results
      // Admins can see all transactions if they don't specify businessId
      if (!req.user || req.user.role !== 'admin') {
        return res.json({
          count: 0,
          total: 0,
          items: [],
          limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
          skip: Math.max(Number(skip) || 0, 0)
        });
      }
    }

    if (status) q.status = status;
    if (method) q.method = method;
    if (storeId) q.storeIds = { $in: [storeId] };

    if (from || to) {
      q.createdAt = {};
      if (from) q.createdAt.$gte = new Date(Number(from) || String(from));
      if (to) q.createdAt.$lte = new Date(Number(to) || String(to));
    }

    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const sk = Math.max(Number(skip) || 0, 0);
    const wantTransfers = String(include || "").split(",").includes("transfers");

    const [items, total] = await Promise.all([
      Payment.find(q)
        .sort({ createdAt: -1 })
        .skip(sk)
        .limit(lim)
        .lean(),
      Payment.countDocuments(q),
    ]);

    // Format items to match frontend expectations with _derived fields
    const formattedItems = items.map((p) => {
      // Use stored fee/tax/net from database (in paise), or calculate from amount
      const fee = Number(p.fee || 0);
      const tax = Number(p.tax || 0);
      const amount = Number(p.amount || 0);
      const net = Number(p.net || Math.max(0, amount - fee - tax));

      // Calculate transfers total if transfers exist
      const transfers = Array.isArray(p.transfers) ? p.transfers : [];
      const transfersTotal = transfers.reduce((s, t) => s + Number(t.amount || 0), 0);

      // Format response to match Razorpay API format for frontend compatibility
      return {
        id: p.razorpay_payment_id || p._id,
        _id: p._id,
        razorpay_payment_id: p.razorpay_payment_id,
        razorpay_order_id: p.razorpay_order_id,
        order_id: p.razorpay_order_id,
        receipt: p.receipt,
        amount: amount,
        currency: p.currency || "INR",
        status: p.status,
        method: p.method,
        email: p.email,
        contact: p.contact,
        vpa: p.vpa,
        card: p.card,
        created_at: p.createdAt ? Math.floor(new Date(p.createdAt).getTime() / 1000) : null,
        createdAt: p.createdAt,
        _derived: {
          fee,
          tax,
          net,
          transfersTotal,
          hasTransfers: transfers.length > 0,
        },
        ...(wantTransfers && transfers.length > 0 ? {
          transfers: transfers.map(t => ({
            id: t.transfer_id || t.account,
            account: t.account,
            amount: t.amount,
            currency: t.currency || "INR",
            status: t.status,
            on_hold: t.on_hold,
            on_hold_until: t.on_hold_until,
            notes: t.notes || {},
          }))
        } : {}),
      };
    });

    return res.json({
      count: total,
      total,
      items: formattedItems,
      limit: lim,
      skip: sk
    });
  } catch (err) {
    console.error("listTransactions error:", err);
    return res.status(500).json({ error: "Failed to list transactions" });
  }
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

/* ----------------------------- Invoice Generation ------------------------------ */

/**
 * Generate Razorpay invoice via API (non-GST compliant)
 */
async function generateRazorpayInvoice(invoiceData, payment, business) {
  try {
    // Get OAuth credentials if available, otherwise use platform keys
    let ACCESS_TOKEN = null;
    let oauthAuth = null;

    const businessId = payment?.businessId || invoiceData.businessId;
    if (businessId) {
      oauthAuth = await getOAuthAuthForBusiness(String(businessId));
      if (oauthAuth?.accessToken) {
        ACCESS_TOKEN = oauthAuth.accessToken;
      }
    }

    // Prepare Razorpay invoice payload
    const lineItems = invoiceData.items.map((item) => ({
      name: item.name || 'Item',
      description: `${item.name} - ${item.foodType || 'veg'}`,
      amount: Math.round((item.totalPrice || 0) * 100), // Convert to paise
      quantity: item.quantity || 1,
      unit_amount: Math.round((item.unitPrice || item.totalPrice || 0) * 100), // paise
    }));

    // Add delivery charge as a line item if applicable
    if (invoiceData.deliveryCharge > 0) {
      lineItems.push({
        name: 'Delivery Charge',
        description: 'Delivery fee',
        amount: Math.round(invoiceData.deliveryCharge * 100),
        quantity: 1,
        unit_amount: Math.round(invoiceData.deliveryCharge * 100),
      });
    }

    // Add GST as a line item if applicable (Note: Razorpay API invoices are non-GST compliant, but we can add it as a line item)
    if (invoiceData.gstAmount > 0) {
      lineItems.push({
        name: `GST (${invoiceData.gstPercentage}%)`,
        description: 'GST Tax',
        amount: Math.round(invoiceData.gstAmount * 100),
        quantity: 1,
        unit_amount: Math.round(invoiceData.gstAmount * 100),
      });
    }

    const customerDetails = {
      name: invoiceData.buyerDetails.name || 'Customer',
      contact: invoiceData.buyerDetails.phone || payment?.contact || '',
      email: invoiceData.buyerDetails.email || payment?.email || '',
    };

    // Add billing address if available
    if (invoiceData.buyerDetails.address) {
      const addr = invoiceData.buyerDetails.address;
      customerDetails.billing_address = {
        line1: addr.streetAddress || '',
        city: addr.city || '',
        state: addr.state || '',
        zipcode: addr.pinCode || '',
        country: addr.country || 'IN',
      };
    }

    const invoicePayload = {
      type: 'invoice', // 'invoice' or 'link'
      description: `Invoice for Order ${invoiceData.razorpayOrderId || 'N/A'}`,
      partial_payment: false,
      customer: customerDetails,
      line_items: lineItems,
      currency: 'INR',
      notes: {
        orderId: String(invoiceData.orderId),
        ...(invoiceData.paymentId ? { paymentId: String(invoiceData.paymentId) } : {}),
        businessId: String(invoiceData.businessId),
        invoiceNumber: invoiceData.invoiceNumber,
      },
    };

    let razorpayInvoice;

    if (ACCESS_TOKEN && oauthAuth) {
      // Use OAuth Bearer token
      const response = await fetch('https://api.razorpay.com/v1/invoices', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ACCESS_TOKEN}`,
        },
        body: JSON.stringify(invoicePayload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Razorpay Invoice] OAuth creation failed:', errorText);
        throw new Error(`Razorpay invoice creation failed: ${errorText}`);
      }

      razorpayInvoice = await response.json();
    } else {
      // Use platform keys via SDK
      const rzp = getRazorpay();
      razorpayInvoice = await rzp.invoices.create(invoicePayload);
    }

    console.log('[Razorpay Invoice] Created:', razorpayInvoice.id);
    return razorpayInvoice;
  } catch (error) {
    console.error('[Razorpay Invoice] Error:', error);
    throw error;
  }
}

/**
 * Generate invoice PDF from payment and order data (Custom PDF)
 */
function generateInvoicePDF(invoiceData) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks = [];

      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Register Telugu font (Noto Sans Telugu) for Unicode support
      const path = require('path');
      const fs = require('fs');
      let hasTeluguFont = false;
      try {
        // Font file path: backend-app/fonts/NotoSansTelugu-Regular.ttf
        // __dirname is backend-app/src/controllers, so ../../fonts is backend-app/fonts
        const teluguFontPath = path.resolve(__dirname, '../../fonts/NotoSansTelugu-Regular.ttf');

        if (fs.existsSync(teluguFontPath)) {
          doc.registerFont('Telugu', teluguFontPath);
          hasTeluguFont = true;
          console.log('[generateInvoicePDF] Telugu font (Noto Sans Telugu) registered successfully');
        } else {
          console.warn('[generateInvoicePDF] Telugu font not found at:', teluguFontPath);
          console.warn('[generateInvoicePDF] Telugu text will display as garbled characters');
        }
      } catch (fontErr) {
        console.error('[generateInvoicePDF] Error registering Telugu font:', fontErr.message);
        console.error('[generateInvoicePDF] Error stack:', fontErr.stack);
        hasTeluguFont = false;
      }

      // Header
      doc.fontSize(20).text('TAX INVOICE', { align: 'center' });
      doc.moveDown(0.5);
      doc.fontSize(10).text(`Invoice No: ${invoiceData.invoiceNumber}`, { align: 'center' });
      doc.text(`Date: ${new Date(invoiceData.invoiceDate).toLocaleDateString('en-IN')}`, { align: 'center' });
      doc.moveDown(1);

      // Seller Details (Left)
      doc.fontSize(12).font('Helvetica-Bold').text('From:', 50, 120);
      doc.font('Helvetica').fontSize(10);

      // Seller name with Telugu support
      const sellerName = String(invoiceData.sellerDetails.name || 'Business Name');
      const hasTeluguSeller = /[\u0C00-\u0C7F]/.test(sellerName);
      if (hasTeluguSeller && hasTeluguFont) {
        doc.font('Telugu').text(sellerName, 50, 140);
        doc.font('Helvetica');
      } else {
        doc.text(sellerName, 50, 140);
      }

      if (invoiceData.sellerDetails.address) {
        const addr = invoiceData.sellerDetails.address;
        const streetAddr = String(addr.streetAddress || '');
        const city = String(addr.city || '');
        const state = String(addr.state || '');
        const hasTeluguAddr = /[\u0C00-\u0C7F]/.test(streetAddr + city + state);

        if (hasTeluguAddr && hasTeluguFont) {
          doc.font('Telugu').text(streetAddr, 50, 155);
          doc.text(`${city}, ${state} - ${addr.pinCode || ''}`, 50, 170);
          doc.font('Helvetica');
        } else {
          doc.text(streetAddr, 50, 155);
          doc.text(`${city}, ${state} - ${addr.pinCode || ''}`, 50, 170);
        }
        doc.text(`${addr.country || 'India'}`, 50, 185);
      }
      if (invoiceData.sellerDetails.contact) {
        if (invoiceData.sellerDetails.contact.phone) {
          doc.text(`Phone: ${invoiceData.sellerDetails.contact.phone}`, 50, 200);
        }
        if (invoiceData.sellerDetails.contact.email) {
          doc.text(`Email: ${invoiceData.sellerDetails.contact.email}`, 50, 215);
        }
      }
      if (invoiceData.sellerDetails.gstNumber) {
        doc.text(`GSTIN: ${invoiceData.sellerDetails.gstNumber}`, 50, 230);
      }
      if (invoiceData.sellerDetails.panNumber) {
        doc.text(`PAN: ${invoiceData.sellerDetails.panNumber}`, 50, 245);
      }

      // Buyer Details (Right)
      doc.font('Helvetica-Bold').fontSize(12).text('Bill To:', 300, 120);
      doc.font('Helvetica').fontSize(10);

      // Buyer name with Telugu support
      const buyerName = String(invoiceData.buyerDetails.name || 'Customer');
      const hasTeluguBuyer = /[\u0C00-\u0C7F]/.test(buyerName);
      if (hasTeluguBuyer && hasTeluguFont) {
        doc.font('Telugu').text(buyerName, 300, 140);
        doc.font('Helvetica');
      } else {
        doc.text(buyerName, 300, 140);
      }

      if (invoiceData.buyerDetails.phone) {
        doc.text(`Phone: ${invoiceData.buyerDetails.phone}`, 300, 155);
      }
      if (invoiceData.buyerDetails.email) {
        doc.text(`Email: ${invoiceData.buyerDetails.email}`, 300, 170);
      }
      if (invoiceData.buyerDetails.address) {
        const addr = invoiceData.buyerDetails.address;
        const buyerStreetAddr = String(addr.streetAddress || '');
        const buyerCity = String(addr.city || '');
        const buyerState = String(addr.state || '');
        const hasTeluguBuyerAddr = /[\u0C00-\u0C7F]/.test(buyerStreetAddr + buyerCity + buyerState);

        if (hasTeluguBuyerAddr && hasTeluguFont) {
          if (buyerStreetAddr) doc.font('Telugu').text(buyerStreetAddr, 300, 185);
          if (buyerCity || buyerState || addr.pinCode) {
            doc.text(`${buyerCity}, ${buyerState} - ${addr.pinCode || ''}`, 300, 200);
          }
          doc.font('Helvetica');
        } else {
          if (buyerStreetAddr) doc.text(buyerStreetAddr, 300, 185);
          if (buyerCity || buyerState || addr.pinCode) {
            doc.text(`${buyerCity}, ${buyerState} - ${addr.pinCode || ''}`, 300, 200);
          }
        }
      }

      // Items Table
      let yPos = 280;
      doc.font('Helvetica-Bold').fontSize(10);
      doc.text('S.No', 50, yPos);
      doc.text('Item Name', 100, yPos);
      doc.text('Qty', 350, yPos);
      doc.text('Unit Price', 400, yPos);
      doc.text('Total', 480, yPos);

      // Draw line
      yPos += 15;
      doc.moveTo(50, yPos).lineTo(550, yPos).stroke();

      // Items
      doc.font('Helvetica').fontSize(9);
      invoiceData.items.forEach((item, index) => {
        yPos += 20;
        doc.text(String(index + 1), 50, yPos);

        // Check if item name contains Telugu characters (Unicode range 0C00-0C7F)
        const itemName = String(item.name || 'Item');
        const hasTelugu = /[\u0C00-\u0C7F]/.test(itemName);

        if (hasTelugu && hasTeluguFont) {
          // Use Telugu font for Telugu text
          doc.font('Telugu').text(itemName, 100, yPos, { width: 240, ellipsis: true });
          doc.font('Helvetica'); // Reset to Helvetica for numbers
        } else {
          doc.text(itemName, 100, yPos, { width: 240, ellipsis: true });
        }

        doc.text(String(item.quantity || 0), 350, yPos);
        doc.text(`₹${(item.unitPrice || 0).toFixed(2)}`, 400, yPos);
        doc.text(`₹${(item.totalPrice || 0).toFixed(2)}`, 480, yPos);
      });

      // Summary
      yPos += 30;
      doc.moveTo(50, yPos).lineTo(550, yPos).stroke();
      yPos += 20;

      doc.font('Helvetica').fontSize(10);
      doc.text('Subtotal:', 400, yPos);
      doc.text(`₹${invoiceData.subtotalAmount.toFixed(2)}`, 480, yPos);
      yPos += 15;

      if (invoiceData.deliveryCharge > 0) {
        doc.text('Delivery Charge:', 400, yPos);
        doc.text(`₹${invoiceData.deliveryCharge.toFixed(2)}`, 480, yPos);
        yPos += 15;
      }

      if (invoiceData.gstAmount > 0) {
        doc.text(`GST (${invoiceData.gstPercentage}%):`, 400, yPos);
        doc.text(`₹${invoiceData.gstAmount.toFixed(2)}`, 480, yPos);
        yPos += 15;
      }

      doc.moveTo(400, yPos).lineTo(550, yPos).stroke();
      yPos += 15;

      doc.font('Helvetica-Bold').fontSize(12);
      doc.text('Total Amount:', 400, yPos);
      doc.text(`₹${invoiceData.totalAmount.toFixed(2)}`, 480, yPos);

      // Payment Information
      yPos += 40;
      doc.font('Helvetica-Bold').fontSize(10).text('Payment Information:', 50, yPos);
      yPos += 15;
      doc.font('Helvetica').fontSize(9);
      doc.text(`Payment Method: ${invoiceData.paymentMethod || 'N/A'}`, 50, yPos);
      yPos += 12;
      doc.text(`Payment Status: ${invoiceData.paymentStatus || 'N/A'}`, 50, yPos);
      if (invoiceData.razorpayPaymentId) {
        yPos += 12;
        doc.text(`Transaction ID: ${invoiceData.razorpayPaymentId}`, 50, yPos);
      }

      // Footer
      const pageHeight = doc.page.height;
      const pageWidth = doc.page.width;
      doc.fontSize(8)
        .font('Helvetica')
        .text('This is a computer-generated invoice and does not require a signature.', 50, pageHeight - 50, {
          align: 'center',
          width: pageWidth - 100,
        });

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

// POST /api/payments/invoice/generate
// Generate invoice from payment/order
// Query params: method='custom'|'razorpay'|'both'|'auto' (default: 'auto')
// 'auto' will automatically choose: Razorpay invoice for Razorpay payments, custom for others
exports.generateInvoice = async (req, res) => {
  try {
    const { paymentId, orderId } = req.body || {};
    let method = req.query.method || req.body.method || 'auto'; // 'custom', 'razorpay', 'both', or 'auto'

    // Find payment (optional - COD orders may not have payment records)
    let payment = null;
    if (paymentId || req.query.paymentId) {
      payment = await Payment.findById(paymentId || req.query.paymentId)
        .populate('appOrderId')
        .populate('businessId')
        .populate('userId')
        .lean();
    }

    // Find order (required)
    const order = await Order.findById(orderId || payment?.appOrderId || req.query.orderId)
      .populate('user')
      .populate('restaurantId')
      .populate('customerAddress')
      .lean();

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Check if invoice already exists (by orderId, paymentId is optional)
    let invoice = await Invoice.findOne({
      ...(payment?._id ? { paymentId: payment._id } : {}),
      orderId: order._id,
    });

    if (invoice) {
      // Return existing invoice
      return res.json({
        success: true,
        invoice: invoice,
        message: 'Invoice already exists',
      });
    }

    // Get business details
    const business = await Business.findById(order.restaurantId || payment.businessId).lean();
    if (!business) {
      return res.status(404).json({ error: 'Business not found' });
    }

    // Get customer address if available
    let customerAddress = null;
    if (order.customerAddress) {
      if (typeof order.customerAddress === 'object') {
        customerAddress = order.customerAddress;
      } else {
        customerAddress = await CustomerAddress.findById(order.customerAddress).lean();
      }
    }

    // Prepare invoice data
    // Extract userId - handle both populated and non-populated user
    const userId = order.user?._id || order.user || payment?.userId || order.userId || null;
    if (!userId) {
      return res.status(400).json({ error: 'User ID not found in order' });
    }

    const invoiceData = {
      orderId: order._id,
      paymentId: payment?._id || null, // Optional for COD orders
      businessId: business._id,
      userId: userId,

      // Seller (Business) details
      sellerDetails: {
        name: business.name || 'Business',
        address: business.address || {},
        contact: business.contact || {},
        gstNumber: business.gstNumber || null,
        gstRegistrationType: business.gstRegistrationType || null,
        panNumber: business.panDetails?.panNumber || null,
      },

      // Buyer (Customer) details
      buyerDetails: {
        name: order.customerName || 'Customer',
        phone: order.customerPhone ? String(order.customerPhone) : null,
        email: payment?.email || null,
        address: customerAddress ? {
          streetAddress: customerAddress.streetAddress || customerAddress.address || customerAddress.street || '',
          city: customerAddress.city || '',
          state: customerAddress.state || '',
          country: customerAddress.country || 'India',
          pinCode: customerAddress.pinCode || customerAddress.pincode || '',
        } : null,
      },

      // Order items
      items: (order.items || []).map((item) => ({
        name: item.name || 'Item',
        quantity: item.quantity || 0,
        unitPrice: item.unitPrice || item.totalPrice || 0,
        totalPrice: item.lineTotal || (item.totalPrice * (item.quantity || 1)) || 0,
        foodType: item.foodType || 'veg',
        lineKind: item.lineKind || 'standard',
      })),

      // Financial summary
      subtotalAmount: order.subtotalAmount || 0,
      deliveryCharge: order.deliveryCharge || 0,
      gstAmount: order.gstAmount || 0,
      gstPercentage: order.gstPercentage || 0,
      totalAmount: order.totalAmount || (payment ? payment.amount / 100 : 0),

      // Payment information
      paymentMethod: order.paymentMethod || payment?.paymentMethod || 'N/A',
      paymentStatus: order.paymentStatus || (payment?.status === 'paid' ? 'COMPLETED' : 'PENDING'),
      razorpayPaymentId: payment?.razorpay_payment_id || null,
      razorpayOrderId: payment?.razorpay_order_id || null,
    };

    // Generate invoice number before creating invoice
    const invoiceCount = await Invoice.countDocuments();
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const sequence = String(invoiceCount + 1).padStart(6, '0');
    const invoiceNumber = `INV-${year}${month}${day}-${sequence}`;

    // Add invoice number to invoice data for PDF generation
    invoiceData.invoiceNumber = invoiceNumber;
    invoiceData.invoiceDate = date;

    // Auto-detect method if 'auto' is specified
    if (method === 'auto') {
      // Check if this is a Razorpay payment (has razorpay_payment_id)
      const isRazorpayPayment = !!(payment?.razorpay_payment_id || payment?.razorpay_order_id);
      // Check if payment method is online (not COD)
      const isOnlinePayment = (payment?.paymentMethod || order.paymentMethod || '').includes('ONLINE');

      if (isRazorpayPayment && isOnlinePayment) {
        // Razorpay payment → generate Razorpay invoice
        method = 'razorpay';
        console.log('[generateInvoice] Auto-detected: Razorpay payment, generating Razorpay invoice');
      } else {
        // COD or other payment → generate custom invoice
        method = 'custom';
        console.log('[generateInvoice] Auto-detected: Non-Razorpay payment, generating custom invoice');
      }
    }

    let customInvoice = null;
    let razorpayInvoice = null;
    let pdfBase64 = null;
    let razorpayInvoiceId = null;
    let razorpayInvoiceUrl = null;

    // Generate custom PDF invoice
    if (method === 'custom' || method === 'both') {
      try {
        const pdfBuffer = await generateInvoicePDF(invoiceData);
        pdfBase64 = pdfBuffer.toString('base64');
        console.log('[generateInvoice] Custom PDF generated');
      } catch (pdfError) {
        console.error('[generateInvoice] Custom PDF generation failed:', pdfError);
        if (method === 'custom') {
          throw pdfError;
        }
      }
    }

    // Generate Razorpay invoice (only if payment exists and method requires it)
    if ((method === 'razorpay' || method === 'both') && payment) {
      try {
        razorpayInvoice = await generateRazorpayInvoice(invoiceData, payment, business);
        razorpayInvoiceId = razorpayInvoice.id;
        razorpayInvoiceUrl = razorpayInvoice.short_url || razorpayInvoice.url || null;
        console.log('[generateInvoice] Razorpay invoice created:', razorpayInvoiceId);
      } catch (rzpError) {
        console.error('[generateInvoice] Razorpay invoice generation failed:', rzpError);
        if (method === 'razorpay') {
          // If Razorpay fails and it's the only method, try custom as fallback
          if (!pdfBase64) {
            const pdfBuffer = await generateInvoicePDF(invoiceData);
            pdfBase64 = pdfBuffer.toString('base64');
            console.log('[generateInvoice] Fallback to custom PDF');
          }
        }
      }
    } else if ((method === 'razorpay' || method === 'both') && !payment) {
      // For COD orders without payment, fallback to custom invoice
      console.log('[generateInvoice] No payment record found, using custom invoice for COD order');
      if (!pdfBase64) {
        const pdfBuffer = await generateInvoicePDF(invoiceData);
        pdfBase64 = pdfBuffer.toString('base64');
      }
    }

    // Create invoice record
    invoice = await Invoice.create({
      ...invoiceData,
      invoiceNumber: invoiceNumber,
      invoiceDate: date,
      pdfBase64: pdfBase64,
      razorpayInvoiceId: razorpayInvoiceId,
      razorpayInvoiceUrl: razorpayInvoiceUrl,
      status: payment?.status === 'paid' ? 'paid' : 'issued',
    });

    console.log('[generateInvoice] Invoice created:', invoice.invoiceNumber);

    const response = {
      success: true,
      invoice: invoice,
      method: method,
      message: 'Invoice generated successfully',
    };

    if (pdfBase64) {
      response.pdfBase64 = pdfBase64;
      response.hasCustomPDF = true;
    }

    if (razorpayInvoice) {
      response.razorpayInvoice = {
        id: razorpayInvoice.id,
        url: razorpayInvoice.short_url || razorpayInvoice.url,
        status: razorpayInvoice.status,
        amount: razorpayInvoice.amount,
        currency: razorpayInvoice.currency,
      };
      response.hasRazorpayInvoice = true;
    }

    return res.json(response);
  } catch (err) {
    console.error('[generateInvoice] Error:', err);
    return res.status(500).json({ error: 'Failed to generate invoice', details: err.message });
  }
};

// GET /api/payments/invoice/:invoiceId
// Get invoice details
exports.getInvoice = async (req, res) => {
  try {
    const { invoiceId } = req.params;

    const invoice = await Invoice.findById(invoiceId)
      .populate('orderId')
      .populate('paymentId')
      .populate('businessId')
      .populate('userId')
      .lean();

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    return res.json({
      success: true,
      invoice: invoice,
    });
  } catch (err) {
    console.error('[getInvoice] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch invoice', details: err.message });
  }
};

// GET /api/payments/invoice/order/:orderId
// Get invoice by orderId
exports.getInvoiceByOrderId = async (req, res) => {
  try {
    const { orderId } = req.params;

    const invoice = await Invoice.findOne({ orderId: toObjectId(orderId) })
      .populate('orderId')
      .populate('paymentId')
      .populate('businessId')
      .populate('userId')
      .lean();

    if (!invoice) {
      // Return 200 with success: false instead of 404, since invoice not existing is expected
      return res.json({
        success: false,
        invoice: null,
        message: 'Invoice not found for this order. You can generate one.',
      });
    }

    return res.json({
      success: true,
      invoice: invoice,
    });
  } catch (err) {
    console.error('[getInvoiceByOrderId] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch invoice', details: err.message });
  }
};

// GET /api/payments/invoice/:invoiceId/download
// Download invoice PDF
exports.downloadInvoice = async (req, res) => {
  try {
    const { invoiceId } = req.params;

    const invoice = await Invoice.findById(invoiceId).lean();

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (!invoice.pdfBase64) {
      // Regenerate PDF if not available
      const payment = await Payment.findById(invoice.paymentId)
        .populate('appOrderId')
        .populate('businessId')
        .lean();
      const order = await Order.findById(invoice.orderId).lean();
      const business = await Business.findById(invoice.businessId).lean();

      if (!payment || !order || !business) {
        return res.status(404).json({ error: 'Related records not found' });
      }

      const pdfBuffer = await generateInvoicePDF(invoice);
      const pdfBase64 = pdfBuffer.toString('base64');

      await Invoice.findByIdAndUpdate(invoiceId, { pdfBase64 });
      invoice.pdfBase64 = pdfBase64;
    }

    const pdfBuffer = Buffer.from(invoice.pdfBase64, 'base64');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="invoice-${invoice.invoiceNumber}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[downloadInvoice] Error:', err);
    return res.status(500).json({ error: 'Failed to download invoice', details: err.message });
  }
};

// GET /api/payments/invoice/:invoiceId/view
// View invoice PDF in browser
// If it's a Razorpay invoice, redirects to Razorpay URL; otherwise shows custom PDF
exports.viewInvoice = async (req, res) => {
  try {
    const { invoiceId } = req.params;

    const invoice = await Invoice.findById(invoiceId).lean();

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    // If this is a Razorpay invoice (has razorpayInvoiceUrl but no custom PDF), redirect to Razorpay
    if (invoice.razorpayInvoiceUrl && !invoice.pdfBase64) {
      console.log('[viewInvoice] Redirecting to Razorpay invoice:', invoice.razorpayInvoiceUrl);
      return res.redirect(invoice.razorpayInvoiceUrl);
    }

    if (!invoice.pdfBase64) {
      // Regenerate PDF if not available
      const payment = await Payment.findById(invoice.paymentId)
        .populate('appOrderId')
        .populate('businessId')
        .lean();
      const order = await Order.findById(invoice.orderId).lean();
      const business = await Business.findById(invoice.businessId).lean();

      if (!payment || !order || !business) {
        return res.status(404).json({ error: 'Related records not found' });
      }

      const pdfBuffer = await generateInvoicePDF(invoice);
      const pdfBase64 = pdfBuffer.toString('base64');

      await Invoice.findByIdAndUpdate(invoiceId, { pdfBase64 });
      invoice.pdfBase64 = pdfBase64;
    }

    const pdfBuffer = Buffer.from(invoice.pdfBase64, 'base64');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="invoice-${invoice.invoiceNumber}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[viewInvoice] Error:', err);
    return res.status(500).json({ error: 'Failed to view invoice', details: err.message });
  }
};

// GET /api/payments/invoice/razorpay/:razorpayInvoiceId
// Get Razorpay invoice details
exports.getRazorpayInvoice = async (req, res) => {
  try {
    const { razorpayInvoiceId } = req.params;

    if (!razorpayInvoiceId) {
      return res.status(400).json({ error: 'razorpayInvoiceId required' });
    }

    // Get OAuth credentials if available, otherwise use platform keys
    let ACCESS_TOKEN = null;
    let oauthAuth = null;

    // Try to get businessId from query or find from invoice
    const businessId = req.query.businessId;
    if (businessId) {
      oauthAuth = await getOAuthAuthForBusiness(toObjectId(businessId));
      if (oauthAuth?.accessToken) {
        ACCESS_TOKEN = oauthAuth.accessToken;
      }
    }

    let razorpayInvoice;

    if (ACCESS_TOKEN && oauthAuth) {
      // Use OAuth Bearer token
      const response = await fetch(`https://api.razorpay.com/v1/invoices/${razorpayInvoiceId}`, {
        headers: {
          Authorization: `Bearer ${ACCESS_TOKEN}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        return res.status(response.status).json({
          error: 'Failed to fetch Razorpay invoice',
          details: errorText
        });
      }

      razorpayInvoice = await response.json();
    } else {
      // Use platform keys via SDK
      const rzp = getRazorpay();
      razorpayInvoice = await rzp.invoices.fetch(razorpayInvoiceId);
    }

    return res.json({
      success: true,
      invoice: razorpayInvoice,
    });
  } catch (err) {
    console.error('[getRazorpayInvoice] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch Razorpay invoice', details: err.message });
  }
};

// GET /api/payments/invoices
// List invoices with filters
exports.listInvoices = async (req, res) => {
  try {
    const {
      businessId,
      userId,
      status,
      from,
      to,
      limit = 50,
      skip = 0,
    } = req.query || {};

    const query = {};

    // Auto-detect businessId from user if not provided
    let finalBusinessId = businessId;
    if (!finalBusinessId && req.user) {
      const userId = toObjectId(req.user.id || req.user._id);
      if (userId) {
        const business = await Business.findOne({ owner: userId }).select('_id').lean();
        if (business) {
          finalBusinessId = business._id;
        }
      }
    }

    if (finalBusinessId) {
      query.businessId = toObjectId(finalBusinessId);
    } else if (!req.user || req.user.role !== 'admin') {
      // Non-admin users must have businessId
      return res.json({
        count: 0,
        total: 0,
        items: [],
        limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
        skip: Math.max(Number(skip) || 0, 0),
      });
    }

    if (userId) query.userId = toObjectId(userId);
    if (status) query.status = status;

    if (from || to) {
      query.invoiceDate = {};
      if (from) query.invoiceDate.$gte = new Date(Number(from) || String(from));
      if (to) query.invoiceDate.$lte = new Date(Number(to) || String(to));
    }

    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const sk = Math.max(Number(skip) || 0, 0);

    const [items, total] = await Promise.all([
      Invoice.find(query)
        .sort({ invoiceDate: -1 })
        .skip(sk)
        .limit(lim)
        .select('-pdfBase64') // Exclude PDF data from list
        .populate('orderId', 'status paymentStatus totalAmount')
        .populate('paymentId', 'status amount razorpay_payment_id')
        .populate('businessId', 'name')
        .populate('userId', 'username name email')
        .lean(),
      Invoice.countDocuments(query),
    ]);

    return res.json({
      count: total,
      total,
      items,
      limit: lim,
      skip: sk,
    });
  } catch (err) {
    console.error('[listInvoices] Error:', err);
    return res.status(500).json({ error: 'Failed to list invoices', details: err.message });
  }
};