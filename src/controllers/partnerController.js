const crypto = require("crypto");
const mongoose = require("mongoose");
const fetch = (...args) =>
  import("node-fetch").then(({ default: f }) => f(...args));

const Partners = require("../models/partnersModel");
const Business = require("../models/businessModel");
const adminMiddleware = require("../middleware/adminMiddleware");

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

/* ------------------------------- Request Flow --------------------------------- */

// POST /api/partners/request
// Business requests Razorpay partner integration
exports.requestPartner = async (req, res) => {
  try {
    const businessId = String(req.body.businessId || "");
    if (!businessId) {
      return res.status(400).json({ error: "businessId is required" });
    }

    // Validate business exists
    const business = await Business.findById(businessId).lean();
    if (!business) {
      return res.status(404).json({ error: "Business not found" });
    }

    // Check if request already exists
    const existingPartner = await Partners.findOne({ businessId });
    if (existingPartner) {
      if (existingPartner.status === "requested") {
        return res.json({
          success: true,
          message: "Request already submitted. It will be processed in 2-3 working days.",
          status: existingPartner.status,
          requestedAt: existingPartner.requestedAt,
        });
      }
      if (existingPartner.status === "approved") {
        return res.json({
          success: true,
          message: "Request already approved. You can now connect your Razorpay account.",
          status: existingPartner.status,
        });
      }
      if (existingPartner.status === "connected") {
        return res.json({
          success: true,
          message: "Razorpay is already connected.",
          status: existingPartner.status,
        });
      }
    }

    // Create or update partner request
    const partner = await Partners.findOneAndUpdate(
      { businessId },
      {
        businessId,
        subdomain: business.subdomain || null,
        status: "requested",
        requestedAt: new Date(),
      },
      { upsert: true, new: true }
    ).populate("businessId", "name subdomain");

    return res.json({
      success: true,
      message: "Request submitted successfully. It will be processed in 2-3 working days.",
      status: partner.status,
      requestedAt: partner.requestedAt,
      subdomain: partner.subdomain,
    });
  } catch (error) {
    console.error("requestPartner error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

/* ------------------------------- Admin Endpoints --------------------------------- */

// GET /api/partners/requests
// Admin: Get all partner requests
exports.getPartnerRequests = async (req, res) => {
  try {
    const { status } = req.query;
    const query = {};
    if (status) {
      query.status = status;
    }

    const partners = await Partners.find(query)
      .populate("businessId", "name subdomain ownerName contact")
      .populate("approvedBy", "username email")
      .sort({ requestedAt: -1 })
      .lean();

    return res.json({
      success: true,
      requests: partners,
      count: partners.length,
    });
  } catch (error) {
    console.error("getPartnerRequests error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

// PUT /api/partners/approve/:id
// Admin: Approve request and add client_id and client_secret
exports.approvePartner = async (req, res) => {
  try {
    const { id } = req.params;
    const { client_id, client_secret, client_id_test, client_secret_test } = req.body;

    if (!client_id || !client_secret) {
      return res.status(400).json({
        error: "client_id and client_secret are required",
      });
    }

    const partner = await Partners.findById(id);
    if (!partner) {
      return res.status(404).json({ error: "Partner request not found" });
    }

    if (partner.status !== "requested") {
      return res.status(400).json({
        error: `Request is already ${partner.status}. Cannot approve.`,
      });
    }

    // Update partner with credentials
    partner.client_id = client_id;
    partner.client_secret = client_secret;
    partner.status = "approved";
    partner.approvedAt = new Date();
    partner.approvedBy = req.user.id;

    // Store test credentials if provided
    if (client_id_test && client_secret_test) {
      partner.client_id_test = client_id_test;
      partner.client_secret_test = client_secret_test;
    }

    await partner.save();

    return res.json({
      success: true,
      message: "Partner request approved successfully. Business will be notified.",
      partner: {
        id: partner._id,
        businessId: partner.businessId,
        subdomain: partner.subdomain,
        status: partner.status,
        approvedAt: partner.approvedAt,
      },
    });
  } catch (error) {
    console.error("approvePartner error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

/* ------------------------------- OAuth Handlers --------------------------------- */

// GET /api/partners/razorpay/connect?businessId=...
// Start OAuth: send business owner to Razorpay consent page
exports.startOAuth = async (req, res) => {
  try {
    const businessId = String(req.query.businessId || "");
    if (!businessId) {
      return res.status(400).json({ error: "businessId is required" });
    }

    // Validate business exists
    const business = await Business.findById(businessId).lean();
    if (!business) {
      return res.status(404).json({ error: "Business not found" });
    }

    // Get partner record with client_id and client_secret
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

    // Use business-specific client_id and client_secret
    const clientId = partner.client_id;
    
    // Construct redirect URI from subdomain stored in database
    const subdomain = partner.subdomain;
    if (!subdomain) {
      return res.status(500).json({
        error: "Subdomain not found. Please contact admin.",
      });
    }

    // Construct redirect URI from subdomain
    // Format: https://{subdomain}.shopatb2b.com/api/partners/razorpay/callback
    // For local: http://localhost:5000/api/partners/razorpay/callback
    const isProduction = process.env.NODE_ENV === 'production';
    const apiBaseUrl = isProduction 
      ? (process.env.API_BASE_URL || `https://${subdomain}.shopatb2b.com`)
      : (process.env.API_BASE_URL || "http://localhost:5000");
    const redirectUri = partner.subdomain;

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

    // Redirect to Razorpay authorization page
    return res.redirect(
      `https://auth.razorpay.com/authorize?${params.toString()}`
    );
  } catch (e) {
    console.error("startOAuth error", e);
    return res.status(500).json({ error: "Unable to start OAuth" });
  }
};

// GET /api/partners/razorpay/callback?code=...&state=...
// OAuth callback: Razorpay redirects browser here with authorization code
exports.oauthCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state) {
      return res.status(400).json({ error: "missing code/state" });
    }

    const businessId = takeState(String(state));
    if (!businessId) {
      return res.status(400).json({ error: "invalid or expired state" });
    }

    // Validate business exists
    const business = await Business.findById(businessId).lean();
    if (!business) {
      return res.status(404).json({ error: "Business not found" });
    }

    // Get partner record with client_id and client_secret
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

    // Use business-specific client_id and client_secret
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
    // Format: https://{subdomain}.shopatb2b.com/api/partners/razorpay/callback
    // For local: http://localhost:5000/api/partners/razorpay/callback
    const isProduction = process.env.NODE_ENV === 'production';
    const apiBaseUrl = isProduction 
      ? (process.env.API_BASE_URL || `https://${subdomain}.shopatb2b.com`)
      : (process.env.API_BASE_URL || "http://localhost:5000");
    const redirectUri = partner.subdomain;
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
      return res.status(400).json({ error: "Token exchange failed" });
    }

    const tok = await resp.json();
    const expiresAt = new Date(
      Date.now() + Number(tok.expires_in || 0) * 1000
    );

    // Store tokens in Partners model and update status
    await Partners.findOneAndUpdate(
      { businessId },
      {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        public_token: tok.public_token, // Checkout key
        razorpay_account_id: tok.razorpay_account_id,
        scope: tok.scope,
        token_type: tok.token_type || "Bearer",
        expires_at: expiresAt,
        app_name: business.name, // Store business name as app_name
        app_id: String(businessId), // Store business ID as app_id
        raw: tok,
        isConnected: true,
        status: "connected",
        connectedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    // Redirect to frontend success page
    // Get frontend URL from environment or use default
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
    return res.redirect(
      `${frontendUrl}/razorpay-partner?connected=true&businessId=${businessId}`
    );
  } catch (e) {
    console.error("oauthCallback error", e);
    return res.status(500).json({ error: "OAuth callback error" });
  }
};

// GET /api/partners/status?businessId=...
// Get partner connection status
exports.getPartnerStatus = async (req, res) => {
  try {
    const businessId = String(req.query.businessId || "");
    if (!businessId) {
      return res.status(400).json({ error: "businessId is required" });
    }

    const partner = await Partners.findOne({ businessId }).lean();

    if (!partner) {
      return res.json({
        status: "not_requested",
        isConnected: false,
        businessId,
      });
    }

    return res.json({
      status: partner.status,
      isConnected: partner.isConnected || partner.status === "connected",
      businessId: partner.businessId,
      subdomain: partner.subdomain,
      razorpay_account_id: partner.razorpay_account_id,
      public_token: partner.public_token,
      app_name: partner.app_name,
      app_id: partner.app_id,
      requestedAt: partner.requestedAt,
      approvedAt: partner.approvedAt,
      connectedAt: partner.connectedAt,
      expires_at: partner.expires_at,
    });
  } catch (error) {
    console.error("getPartnerStatus error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

// POST /api/partners/refresh-token
// Refresh access token using refresh token
exports.refreshToken = async (req, res) => {
  try {
    const { businessId } = req.body;
    if (!businessId) {
      return res.status(400).json({ error: "businessId is required" });
    }

    const partner = await Partners.findOne({ businessId });
    if (!partner || !partner.refresh_token) {
      return res.status(404).json({ error: "Partner not found or no refresh token" });
    }

    // Get business-specific client_id and client_secret
    if (!partner.client_id || !partner.client_secret) {
      return res.status(404).json({
        error: "Partner credentials not found. Please contact admin.",
      });
    }

    const clientId = partner.client_id;
    const clientSecret = partner.client_secret;

    const resp = await fetch("https://auth.razorpay.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: partner.refresh_token,
      }),
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      console.error("Token refresh failed:", errTxt);
      return res.status(400).json({ error: "Token refresh failed" });
    }

    const tok = await resp.json();
    const expiresAt = new Date(
      Date.now() + Number(tok.expires_in || 0) * 1000
    );

    partner.access_token = tok.access_token;
    partner.refresh_token = tok.refresh_token || partner.refresh_token;
    partner.expires_at = expiresAt;
    partner.scope = tok.scope;
    partner.token_type = tok.token_type || "Bearer";
    partner.raw = tok;
    if (tok.public_token) partner.public_token = tok.public_token;
    await partner.save();

    return res.json({
      success: true,
      message: "Token refreshed successfully",
      expires_at: expiresAt,
    });
  } catch (error) {
    console.error("refreshToken error:", error);
    return res.status(500).json({ error: "Server error" });
  }
};

// Helper function to get fresh access token (auto-refresh if needed)
// This is used by paymentController and other modules
exports.getFreshAccessToken = async function getFreshAccessToken(businessId) {
  const partner = await Partners.findOne({ businessId });
  if (!partner) return null;

  // Check if token is still valid (with 60s buffer)
  if (
    partner.expires_at &&
    partner.expires_at.getTime() - Date.now() > 60_000
  ) {
    return partner.access_token;
  }

  // Token expired or expiring soon, refresh it
  if (!partner.refresh_token) {
    console.warn(`No refresh token for business ${businessId}`);
    return partner.access_token; // Return old token as fallback
  }

  try {
    // Get business-specific client_id and client_secret
    if (!partner.client_id || !partner.client_secret) {
      console.error(`OAuth credentials missing for business ${businessId}`);
      return partner.access_token;
    }

    const clientId = partner.client_id;
    const clientSecret = partner.client_secret;

    const resp = await fetch("https://auth.razorpay.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: partner.refresh_token,
      }),
    });

    if (!resp.ok) {
      console.error("Token refresh failed");
      return partner.access_token; // Fallback to old token
    }

    const tok = await resp.json();
    partner.access_token = tok.access_token;
    partner.refresh_token = tok.refresh_token || partner.refresh_token;
    partner.expires_at = new Date(
      Date.now() + Number(tok.expires_in || 0) * 1000
    );
    partner.scope = tok.scope;
    partner.token_type = tok.token_type || "Bearer";
    partner.raw = tok;
    if (tok.public_token) partner.public_token = tok.public_token;
    await partner.save();

    return partner.access_token;
  } catch (error) {
    console.error("Error refreshing token:", error);
    return partner.access_token; // Fallback to old token
  }
};

