const express = require("express");
const {
    // Registration OTP Functions (Customer)
    sendOTP,
    verifyOTPOnly,
    completePhoneRegistration,
    sendEmailOTPHandler,
    verifyEmailOTPOnly,
    completeEmailRegistration,

    // Business Registration (Firebase Email Verification)
    completeBusinessRegistration,

    // Login Functions
    googleAuth,
    emailDirectLogin,
    phoneDirectLogin,
    checkEmail,
    cleanupInconsistentUser,

    // Profile & Other
    getProfile,
    updateProfile,
    uploadImage,
    logout,
    transferToken,
    sendLoginOTP,
    verifyLoginOTP,
    logoutAllDevices
} = require("../controllers/authController");

const authMiddleware = require("../middleware/authMiddleware");

const router = express.Router();

/* =========================
   📧 EMAIL REGISTRATION (Customer OTP Flow)
========================= */
router.post("/send-email-otp", sendEmailOTPHandler);
router.post("/verify-email-otp-only", verifyEmailOTPOnly);
router.post("/complete-email-registration", completeEmailRegistration);

/* =========================
   🏢 BUSINESS REGISTRATION (Firebase Email Verification Flow)
========================= */
router.post("/complete-business-registration", completeBusinessRegistration);

/* =========================
   📱 PHONE REGISTRATION (OTP)
========================= */
router.post("/send-otp", sendOTP);
router.post("/verify-otp-only", verifyOTPOnly);
router.post("/complete-phone-registration", completePhoneRegistration);

/* =========================
   🔐 STANDARD AUTH ROUTES
========================= */

router.post("/login", emailDirectLogin);
router.post("/google-login", googleAuth);
router.post("/register", completeBusinessRegistration);

/* =========================
   🔐 LOGIN (No OTP)
========================= */
router.post("/google-auth", googleAuth);
router.post("/email-direct-login", emailDirectLogin);
router.post("/phone-direct-login", phoneDirectLogin);
router.post("/send-login-otp", sendLoginOTP);
router.post("/verify-login-otp", verifyLoginOTP);
router.post("/logout-all", authMiddleware, logoutAllDevices);
router.post("/check-email", checkEmail);


/* =========================
   🧹 CLEANUP
========================= */
router.post("/cleanup-user", cleanupInconsistentUser);

/* =========================
   👤 PROFILE
========================= */
router.get("/profile", authMiddleware, getProfile);
router.put("/profile", authMiddleware, updateProfile);
router.post("/upload-image", authMiddleware, uploadImage);

/* =========================
   🚪 LOGOUT & TOKEN
========================= */
router.post("/logout", logout);
router.post("/transfer-token", transferToken);

module.exports = router;