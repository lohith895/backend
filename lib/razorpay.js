const Razorpay = require('razorpay');

//  global fetch 
const _fetch =
  typeof fetch === 'function'
    ? fetch.bind(global)
    : (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const V1_BASE = 'https://api.razorpay.com/v1';
const V2_BASE = 'https://api.razorpay.com/v2';

let _rzp = null;

// Trim process.env variables to avoid trailing/leading space issues for Razorpay
process.env.RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || '').trim();
process.env.RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();

/** Lazily create a single Razorpay client */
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

/** Build Basic Auth header for direct REST calls (v2 Route APIs) */
function authHeader() {
  const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
  const token = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
  return `Basic ${token}`;
}

/** Minimal helper for calling Razorpay REST (v1/v2) */
async function requestJson(url, { method = 'GET', body, headers = {} } = {}) {
  const res = await _fetch(url, {
    method,
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }

  if (!res.ok) {
    const err = new Error(`Razorpay API ${method} ${url} failed: ${res.status}`);
    err.status = res.status;
    err.response = json;
    throw err;
  }
  return json;
}



/** Step 1: Create Linked Account (returns account object) */
async function createLinkedAccount(payload) {
  return requestJson(`${V2_BASE}/accounts`, { method: 'POST', body: payload });
}

/** Step 2: Create Stakeholder for a Linked Account (returns stakeholder object) */
async function createStakeholder(accountId, payload) {
  return requestJson(`${V2_BASE}/accounts/${accountId}/stakeholders`, {
    method: 'POST',
    body: payload,
  });
}

/** Step 3: Request Product Configuration (Route) – returns product object (with id) */
async function requestProductConfiguration(accountId, payload = { product: 'route' }) {
  return requestJson(`${V2_BASE}/accounts/${accountId}/products`, {
    method: 'POST',
    body: payload,
  });
}

/** Step 4: Update Product Configuration (provide bank details, etc.) */
async function updateProductConfiguration(accountId, productId, payload) {
  if (!productId) {
    throw new Error('updateProductConfiguration: productId is required (store it from step 3)');
  }
  return requestJson(`${V2_BASE}/accounts/${accountId}/products/${productId}`, {
    method: 'PATCH',
    body: payload,
  });
}

/** Get a Linked Account (useful to poll for activation) */
async function getLinkedAccount(accountId) {
  return requestJson(`${V2_BASE}/accounts/${accountId}`, { method: 'GET' });
}

/* 
   Transfers (v1) helpers
*/

/**
 * Create transfers from a captured payment.
 * @param {string} razorpayPaymentId - rzp payment id
 * @param {Array<{account:string, amount:number, currency?:string, notes?:object, on_hold?:boolean, on_hold_until?:number}>} transfers
 */
async function createTransfersFromPayment(razorpayPaymentId, transfers) {
  if (!razorpayPaymentId) throw new Error('createTransfersFromPayment: paymentId required');
  if (!Array.isArray(transfers) || transfers.length === 0) return { items: [] };

  return requestJson(`${V1_BASE}/payments/${razorpayPaymentId}/transfers`, {
    method: 'POST',
    body: { transfers },
  });
}

/** Convenience: create order (can include `transfers` for pre-split) via SDK */
async function createOrder(orderPayload) {
  const rzp = getRazorpay();
  return rzp.orders.create(orderPayload);
}

/* 
   Webhook signature verification
*/

/**
 * Verify webhook using Razorpay SDK helper.
 * @param {string|Buffer} body - raw request body as string/buffer
 * @param {string} signature - header 'x-razorpay-signature'
 * @param {string} secret - your webhook secret
 * @returns {boolean}
 */
function verifyWebhookSignature(body, signature, secret) {
  try {
    Razorpay.validateWebhookSignature(body, signature, secret);
    return true;
  } catch {
    return false;
  }
}

/* 
   Exports
*/

//  backward compatibility: default export is the SDK instance.
const rzpInstance = getRazorpay();
module.exports = rzpInstance;

//  expose helpers on the same export (non-breaking for existing code).
module.exports.getRazorpay = getRazorpay;
module.exports.verifyWebhookSignature = verifyWebhookSignature;
module.exports.routeApi = {
  createLinkedAccount,
  createStakeholder,
  requestProductConfiguration,
  updateProductConfiguration,
  getLinkedAccount,
  createTransfersFromPayment,
  createOrder,
};
