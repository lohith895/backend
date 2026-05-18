const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');

// Models
const User = require('../models/userModel');
const Order = require('../models/orderModel');
const Restaurant = require('../models/businessModel');
const Device = require('../models/DeviceModel');
const DeliveryPartner = require('../models/deliveryPartnerModel');

// Services & Utils
const sendSMSLoginOTP = require('../utils/sms/sendLoginOTP');
const { sendEmailOTP } = require('../utils/emailService');


// Initialize Firebase Admin if not already initialized
if (!admin.apps.length) {
    try {
        const projectId = process.env.FIREBASE_PROJECT_ID;
        const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
        const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

        if (projectId && clientEmail && privateKey) {
            admin.initializeApp({
                credential: admin.credential.cert({
                    projectId,
                    clientEmail,
                    privateKey,
                })
            });
            console.log('✅ Firebase Admin SDK initialized via Environment Variables');
        } else {
            const serviceAccountPath = path.join(__dirname, '../../serviceAccountKey.json');
            if (fs.existsSync(serviceAccountPath)) {
                const serviceAccount = require(serviceAccountPath);
                admin.initializeApp({
                    credential: admin.credential.cert(serviceAccount)
                });
                console.log('✅ Firebase Admin SDK initialized via serviceAccountKey.json');
            } else {
                console.warn('⚠️ Firebase Admin SDK: No credentials found (.env or JSON)');
            }
        }
    } catch (error) {
        console.error('❌ Error initializing Firebase Admin:', error);
    }
}

// Store OTPs temporarily (use Redis in production)
const otpStore = new Map();
// Store verified emails/phones temporarily (for completing registration)
const verifiedContacts = new Map();

// Generate JWT token
const generateToken = (user) => {
    return jwt.sign(
        { id: user._id, email: user.email, role: user.role },
        process.env.JWT_SECRET,
        { expiresIn: '30d' }
    );
};

// Set token cookie
const setTokenCookie = (res, token) => {
    const isProduction = process.env.NODE_ENV === "production";

    res.cookie("token", token, {
        httpOnly: true,

        //  HTTPS required in production
        secure: isProduction,

        //  Cross-domain allowed in production
        sameSite: isProduction ? "None" : "Lax",

        maxAge: 30 * 24 * 60 * 60 * 1000,
    });
};

// Generate OTP
const generateOTP = () => {
    return Math.floor(100000 + Math.random() * 900000).toString();
};

const buildOtpSuccessPayload = (message, smsResult) => {
    const payload = {
        success: true,
        message,
        expiresIn: 600
    };

    if (process.env.NODE_ENV !== 'production' && smsResult?.devMode && smsResult?.otp) {
        payload.devMode = true;
        payload.devOtp = smsResult.otp;
    }

    return payload;
};

// ==================== HELPER: Check User in Both Systems ====================
const checkEmailUser = async (email) => {
    const formattedEmail = email.toLowerCase().trim();
    
    const dbUser = await User.findOne({ email: formattedEmail });
    
    let firebaseUser = null;
    try {
        firebaseUser = await admin.auth().getUserByEmail(formattedEmail);
    } catch (error) {
        if (error.code !== 'auth/user-not-found') {
            console.error('Firebase check error:', error);
        }
    }
    
    return {
        dbUser,
        firebaseUser,
        existsInBoth: !!(dbUser && firebaseUser),
        existsInNeither: !dbUser && !firebaseUser,
        existsOnlyInDB: !!(dbUser && !firebaseUser),
        existsOnlyInFirebase: !!(!dbUser && firebaseUser)
    };
};

const normalizePhone = (phone) => {
    if (!phone) return "";
    return String(phone).replace(/\D/g, "").slice(-10);
};

const checkPhoneUser = async (phone) => {
    const formattedPhone = normalizePhone(phone);
    const phoneWithCode = `+91${formattedPhone}`;
    
    const dbUser = await User.findOne({ phone: phoneWithCode });
    
    let firebaseUser = null;
    try {
        firebaseUser = await admin.auth().getUserByPhoneNumber(phoneWithCode);
    } catch (error) {
        if (error.code !== 'auth/user-not-found') {
            console.error('Firebase check error:', error);
        }
    }
    
    return {
        dbUser,
        firebaseUser,
        phoneWithCode,
        formattedPhone,
        existsInBoth: !!(dbUser && firebaseUser),
        existsInNeither: !dbUser && !firebaseUser,
        existsOnlyInDB: !!(dbUser && !firebaseUser),
        existsOnlyInFirebase: !!(!dbUser && firebaseUser)
    };
};

// ==================== CHECK EMAIL EXISTS ====================
const checkEmail = async (req, res) => {
    try {
        const { email } = req.body;
        
        if (!email) {
            return res.status(400).json({ exists: false, message: "Email required" });
        }

        const { existsInBoth } = await checkEmailUser(email);
        
        return res.json({ 
            exists: existsInBoth,
            message: existsInBoth ? "Email already registered" : "Email available"
        });
    } catch (error) {
        console.error('[checkEmail] Error:', error);
        return res.status(500).json({ exists: false, message: "Server error" });
    }
};

// ==================== SEND EMAIL OTP (Customer Registration Only) ====================
const sendEmailOTPHandler = async (req, res) => {
    try {
        const { email, isRegistration } = req.body;

        console.log("🔥 sendEmailOTP HIT", email, "isRegistration:", isRegistration);

        if (!email) {
            return res.status(400).json({ success: false, message: "Email required" });
        }

        const formattedEmail = email.toLowerCase().trim();

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(formattedEmail)) {
            return res.status(400).json({ success: false, message: "Invalid email format" });
        }

        const { dbUser, firebaseUser, existsInBoth, existsOnlyInDB, existsOnlyInFirebase } = await checkEmailUser(formattedEmail);

        if (isRegistration) {
            if (existsInBoth) {
                return res.status(409).json({ 
                    success: false, 
                    message: "Email already registered. Please login instead." 
                });
            }
            
            if (existsOnlyInDB) {
                console.log('Cleaning up orphaned DB user:', dbUser._id);
                await User.findByIdAndDelete(dbUser._id);
            } else if (existsOnlyInFirebase) {
                console.log('Cleaning up orphaned Firebase user:', firebaseUser.uid);
                await admin.auth().deleteUser(firebaseUser.uid);
            }
        }

        const otp = generateOTP();

        otpStore.set(formattedEmail, {
            otp,
            expiresAt: Date.now() + 10 * 60 * 1000,
            attempts: 0,
            type: 'email'
        });

        console.log("[sendEmailOTP] Generated OTP:", otp, "for email:", formattedEmail);

        const emailResult = await sendEmailOTP(formattedEmail, otp);

        if (!emailResult.success) {
            console.error("[sendEmailOTP] Email send failed");
            otpStore.delete(formattedEmail);
            return res.status(500).json({
                success: false,
                message: "Failed to send OTP email"
            });
        }

        return res.json({
            success: true,
            message: "OTP sent to your email successfully",
            expiresIn: 600
        });

    } catch (err) {
        console.error("[sendEmailOTP] ERROR:", err);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

// ==================== VERIFY EMAIL OTP ONLY (Customer Registration) ====================
const verifyEmailOTPOnly = async (req, res) => {
    try {
        const { email, otp } = req.body;

        if (!email || !otp) {
            return res.status(400).json({ success: false, message: 'Email and OTP are required' });
        }

        const formattedEmail = email.toLowerCase().trim();
        const storedData = otpStore.get(formattedEmail);

        if (!storedData) {
            return res.status(400).json({ success: false, message: 'OTP expired or not found. Please request a new OTP.' });
        }

        if (Date.now() > storedData.expiresAt) {
            otpStore.delete(formattedEmail);
            return res.status(400).json({ success: false, message: 'OTP expired. Please request a new OTP.' });
        }

        if (storedData.attempts >= 3) {
            otpStore.delete(formattedEmail);
            return res.status(429).json({ success: false, message: 'Too many failed attempts. Please request a new OTP.' });
        }

        if (storedData.otp !== otp) {
            storedData.attempts += 1;
            return res.status(400).json({ success: false, message: 'Invalid OTP. Please try again.' });
        }

        otpStore.delete(formattedEmail);
        verifiedContacts.set(formattedEmail, {
            verified: true,
            type: 'email',
            expiresAt: Date.now() + 10 * 60 * 1000
        });

        return res.json({
            success: true,
            message: 'Email OTP verified successfully'
        });

    } catch (error) {
        console.error('[verifyEmailOTPOnly] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== COMPLETE EMAIL REGISTRATION (Customer OTP Flow) ====================
const completeEmailRegistration = async (req, res) => {
    try {
        const { email, username, password } = req.body;

        if (!email || !username || !password) {
            return res.status(400).json({ success: false, message: 'Email, username, and password are required' });
        }

        if (password.length < 6) {
            return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
        }

        const formattedEmail = email.toLowerCase().trim();

        // Customer flow: must have gone through OTP verification
        const verifiedData = verifiedContacts.get(formattedEmail);
        if (!verifiedData || !verifiedData.verified || verifiedData.type !== 'email') {
            return res.status(400).json({ success: false, message: 'Email not verified. Please verify OTP first.' });
        }

        if (Date.now() > verifiedData.expiresAt) {
            verifiedContacts.delete(formattedEmail);
            return res.status(400).json({ success: false, message: 'Verification expired. Please start over.' });
        }

        const { dbUser, firebaseUser } = await checkEmailUser(formattedEmail);
        
        if (dbUser) {
            await User.findByIdAndDelete(dbUser._id);
        }
        if (firebaseUser) {
            await admin.auth().deleteUser(firebaseUser.uid);
        }

        // Create Firebase user with password (password stored in Firebase ONLY)
        let newFirebaseUser;
        try {
            newFirebaseUser = await admin.auth().createUser({
                email: formattedEmail,
                password: password,
                displayName: username.trim()
            });
            console.log('  Firebase user created:', newFirebaseUser.uid);
        } catch (firebaseError) {
            console.error('[completeEmailRegistration] Firebase create error:', firebaseError);
            verifiedContacts.delete(formattedEmail);
            return res.status(500).json({ success: false, message: 'Failed to create user account' });
        }

        // Create DB user WITHOUT password - only firebaseUid
        let user;
        try {
            user = new User({
                username: username.trim(),
                email: formattedEmail,
                firebaseUid: newFirebaseUser.uid,
                role: 'user',
                isEmailVerified: true,
                isPhoneVerified: false
            });
            
            await user.save();
            console.log('  DB user saved:', user._id, 'firebaseUid:', user.firebaseUid);
        } catch (dbError) {
            console.error('[completeEmailRegistration] DB save error:', dbError);
            try {
                await admin.auth().deleteUser(newFirebaseUser.uid);
            } catch (e) {
                console.error('Rollback Firebase user failed:', e);
            }
            verifiedContacts.delete(formattedEmail);
            return res.status(500).json({ success: false, message: 'Failed to save user data' });
        }

        verifiedContacts.delete(formattedEmail);

        const token = generateToken(user);
        setTokenCookie(res, token);

        return res.json({
            success: true,
            message: 'Registration successful',
            token,
            data: {
                id: user._id,
                username: user.username,
                email: user.email,
                firebaseUid: user.firebaseUid,
                role: user.role
            }
        });

    } catch (error) {
        console.error('[completeEmailRegistration] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== COMPLETE BUSINESS REGISTRATION (Firebase Email Verification Flow) ====================
// Completely separate from completeEmailRegistration (customer OTP flow).
// Business users verify via Firebase's own email verification link — no OTP involved.
const completeBusinessRegistration = async (req, res) => {
    try {
        const { email, username, password, firebaseUid } = req.body;

        if (!email || !username || !password || !firebaseUid) {
            return res.status(400).json({ success: false, message: 'Email, username, password, and firebaseUid are required' });
        }

        if (password.length < 6) {
            return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
        }

        const formattedEmail = email.toLowerCase().trim();

        // Step 1: Verify Firebase user exists and email is verified
        let firebaseUser;
        try {
            firebaseUser = await admin.auth().getUser(firebaseUid);
        } catch (err) {
            console.error('[completeBusinessRegistration] Firebase getUser error:', err);
            return res.status(400).json({ success: false, message: 'Invalid Firebase user. Please register again.' });
        }

        // Confirm email matches
        if (firebaseUser.email?.toLowerCase() !== formattedEmail) {
            return res.status(400).json({ success: false, message: 'Email mismatch. Please try again.' });
        }

        // Confirm email is verified via Firebase
        if (!firebaseUser.emailVerified) {
            return res.status(400).json({ success: false, message: 'Email not verified yet. Please click the link in your inbox first.' });
        }

        // Step 2: Clean up any stale DB user with same email (safety check)
        const existingDbUser = await User.findOne({ email: formattedEmail });
        if (existingDbUser) {
            await User.findByIdAndDelete(existingDbUser._id);
            console.log('[completeBusinessRegistration] Cleaned up stale DB user:', existingDbUser._id);
        }

        // Step 3: Save to DB — Firebase user already created client-side via createUserWithEmailAndPassword
        let user;
        try {
            user = new User({
                username: username.trim(),
                email: formattedEmail,
                firebaseUid: firebaseUid,
                role: 'user',
                isEmailVerified: true,
                isPhoneVerified: false
            });
            await user.save();
            console.log('  [completeBusinessRegistration] DB user saved:', user._id, 'firebaseUid:', user.firebaseUid);
        } catch (dbError) {
            console.error('[completeBusinessRegistration] DB save error:', dbError);
            return res.status(500).json({ success: false, message: 'Failed to save user data' });
        }

        // Step 4: Generate JWT and set cookie
        const token = generateToken(user);
        setTokenCookie(res, token);

        return res.json({
            success: true,
            message: 'Registration successful',
            token,
            data: {
                id: user._id,
                username: user.username,
                email: user.email,
                firebaseUid: user.firebaseUid,
                role: user.role
            }
        });

    } catch (error) {
        console.error('[completeBusinessRegistration] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== SEND PHONE OTP (Registration Only) ====================
const sendOTP = async (req, res) => {
    try {
        const { phone, isRegistration } = req.body;

        console.log("🔥 sendOTP HIT", phone, "isRegistration:", isRegistration);

        if (!phone) {
            return res.status(400).json({ success: false, message: "Phone required" });
        }

        const formattedPhone = normalizePhone(phone);
        if (formattedPhone.length !== 10) {
            return res.status(400).json({ success: false, message: "Invalid phone number. Must be 10 digits." });
        }

        const { dbUser, firebaseUser, existsInBoth, existsOnlyInDB, existsOnlyInFirebase } = await checkPhoneUser(formattedPhone);

        if (isRegistration) {
            if (existsInBoth) {
                return res.status(409).json({ 
                    success: false, 
                    message: "Phone number already registered. Please login instead." 
                });
            }
            
            if (existsOnlyInDB) {
                console.log('Cleaning up orphaned DB user:', dbUser._id);
                await User.findByIdAndDelete(dbUser._id);
            } else if (existsOnlyInFirebase) {
                console.log('Cleaning up orphaned Firebase user:', firebaseUser.uid);
                await admin.auth().deleteUser(firebaseUser.uid);
            }
        }

        const otp = generateOTP();

        otpStore.set(formattedPhone, {
            otp,
            expiresAt: Date.now() + 10 * 60 * 1000,
            attempts: 0,
            type: 'phone'
        });

        console.log("[sendOTP] Generated OTP:", otp);

        const smsResult = await sendSMSLoginOTP(formattedPhone, otp);

        if (!(smsResult?.ok === true || smsResult?.success === true || smsResult?.return === true)) {
            console.error("[sendOTP] SMS failed");
            otpStore.delete(formattedPhone);
            return res.status(500).json({
                success: false,
                message: "Failed to send OTP"
            });
        }

        return res.json(buildOtpSuccessPayload("OTP sent successfully", smsResult));

    } catch (err) {
        console.error("[sendOTP] ERROR:", err);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

// ==================== VERIFY PHONE OTP ONLY ====================
const verifyOTPOnly = async (req, res) => {
    try {
        const { phone, otp } = req.body;

        if (!phone || !otp) {
            return res.status(400).json({ success: false, message: 'Phone and OTP are required' });
        }

        const formattedPhone = normalizePhone(phone);
        const storedData = otpStore.get(formattedPhone);

        if (!storedData) {
            return res.status(400).json({ success: false, message: 'OTP expired or not found. Please request a new OTP.' });
        }

        if (Date.now() > storedData.expiresAt) {
            otpStore.delete(formattedPhone);
            return res.status(400).json({ success: false, message: 'OTP expired. Please request a new OTP.' });
        }

        if (storedData.attempts >= 3) {
            otpStore.delete(formattedPhone);
            return res.status(429).json({ success: false, message: 'Too many failed attempts. Please request a new OTP.' });
        }

        if (storedData.otp !== otp) {
            storedData.attempts += 1;
            return res.status(400).json({ success: false, message: 'Invalid OTP. Please try again.' });
        }

        otpStore.delete(formattedPhone);
        verifiedContacts.set(formattedPhone, {
            verified: true,
            type: 'phone',
            expiresAt: Date.now() + 10 * 60 * 1000
        });

        return res.json({
            success: true,
            message: 'OTP verified successfully'
        });

    } catch (error) {
        console.error('[verifyOTPOnly] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== COMPLETE PHONE REGISTRATION ====================
const completePhoneRegistration = async (req, res) => {
    try {
        const { phone, username } = req.body;

        if (!phone || !username) {
            return res.status(400).json({ success: false, message: 'Phone and username are required' });
        }

        const formattedPhone = normalizePhone(phone);
        const phoneWithCode = `+91${formattedPhone}`;

        const verifiedData = verifiedContacts.get(formattedPhone);
        if (!verifiedData || !verifiedData.verified) {
            return res.status(400).json({ success: false, message: 'Phone not verified. Please verify OTP first.' });
        }

        if (Date.now() > verifiedData.expiresAt) {
            verifiedContacts.delete(formattedPhone);
            return res.status(400).json({ success: false, message: 'Verification expired. Please start over.' });
        }

        const { dbUser, firebaseUser } = await checkPhoneUser(formattedPhone);
        
        if (dbUser) {
            await User.findByIdAndDelete(dbUser._id);
            console.log('Cleaned up existing DB user:', dbUser._id);
        }
        if (firebaseUser) {
            await admin.auth().deleteUser(firebaseUser.uid);
            console.log('Cleaned up existing Firebase user:', firebaseUser.uid);
        }

        let newFirebaseUser;
        try {
            newFirebaseUser = await admin.auth().createUser({
                phoneNumber: phoneWithCode,
                displayName: username.trim()
            });
            console.log('  Firebase user created:', newFirebaseUser.uid);
        } catch (firebaseError) {
            console.error('[completePhoneRegistration] Firebase create error:', firebaseError);
            verifiedContacts.delete(formattedPhone);
            return res.status(500).json({ success: false, message: 'Failed to create user account' });
        }

        let user;
        try {
            user = new User({
                username: username.trim(),
                phone: phoneWithCode,
                firebaseUid: newFirebaseUser.uid,
                role: 'user',
                isPhoneVerified: true,
                isEmailVerified: false
            });
            
            await user.save();
            console.log('  DB user saved:', user._id, 'firebaseUid:', user.firebaseUid);
        } catch (dbError) {
            console.error('[completePhoneRegistration] DB save error:', dbError);
            try {
                await admin.auth().deleteUser(newFirebaseUser.uid);
            } catch (e) {
                console.error('Rollback Firebase user failed:', e);
            }
            verifiedContacts.delete(formattedPhone);
            return res.status(500).json({ success: false, message: 'Failed to save user data' });
        }

        verifiedContacts.delete(formattedPhone);

        const token = generateToken(user);
        setTokenCookie(res, token);

        return res.json({
            success: true,
            message: 'Registration successful',
            token,
            data: {
                id: user._id,
                username: user.username,
                phone: user.phone,
                firebaseUid: user.firebaseUid,
                role: user.role
            }
        });

    } catch (error) {
        console.error('[completePhoneRegistration] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== GOOGLE AUTH ====================
// ==================== GOOGLE AUTH ====================
const googleAuth = async (req, res) => {
    try {
        const { idToken, name: providedName } = req.body;
        console.log('🔥 Google Auth Request with Token');

        if (!idToken) {
            return res.status(400).json({ success: false, message: 'idToken is required' });
        }

        // 1. Verify the ID Token with Firebase Admin
        let decodedToken;
        try {
            decodedToken = await admin.auth().verifyIdToken(idToken);
        } catch (error) {
            console.error('❌ Token verification failed:', error.message);
            return res.status(401).json({ success: false, message: 'Invalid Google Token' });
        }

        const email = decodedToken.email;
        const firebaseUid = decodedToken.uid;
        const name = providedName || decodedToken.name || `User_${Date.now()}`;

        if (!email) {
            return res.status(400).json({ success: false, message: 'Email not found in Google Token' });
        }

        const formattedEmail = email.toLowerCase().trim();

        // 2. Find or create user in your MongoDB
        let user = await User.findOne({ $or: [{ email: formattedEmail }, { firebaseUid }] });
        const isNewUser = !user;

        if (user) {
            if (!user.firebaseUid) {
                user.firebaseUid = firebaseUid;
                await user.save();
            }
            console.log('✅ Google login - existing user:', user._id);
        } else {
            user = await User.create({
                username: name || `User_${Date.now()}`,
                email: formattedEmail,
                firebaseUid,
                role: 'user',
                isEmailVerified: true
            });
            console.log('✅ Google registration - new user:', user._id);
        }

        // ✅ Fetch delivery partner info
        const DeliveryPartner = require('../models/deliveryPartnerModel');
        let deliveryPartner = null;
        let needsRegistration = false;

        try {
            deliveryPartner = await DeliveryPartner.findOne({ user: user._id })
                .select('_id name mobileNumber photo vehicleNumber vehicleType status online');
            
            if (!deliveryPartner && !isNewUser) {
                needsRegistration = true;
            }
        } catch (dpError) {
            console.error('⚠️ Error fetching delivery partner:', dpError);
        }

        const token = generateToken(user);
        setTokenCookie(res, token);

        const response = {
            success: true,
            message: isNewUser ? 'Registration successful' : 'Login successful',
            token,
            data: {
                id: user._id,
                username: user.username,
                email: user.email,
                firebaseUid: user.firebaseUid,
                role: user.role
            },
            needsRegistration
        };

        if (deliveryPartner) {
            response.deliveryPartner = {
                _id: deliveryPartner._id,
                id: deliveryPartner._id,
                name: deliveryPartner.name,
                mobileNumber: deliveryPartner.mobileNumber,
                photo: deliveryPartner.photo,
                vehicleNumber: deliveryPartner.vehicleNumber,
                vehicleType: deliveryPartner.vehicleType,
                status: deliveryPartner.status,
                online: deliveryPartner.online
            };
        }

        return res.json(response);

    } catch (error) {
        console.error('[googleAuth] Error:', error);
        return res.status(500).json({ 
            success: false, 
            message: 'Server error' 
        });
    }
};

// ==================== EMAIL + PASSWORD LOGIN (Firebase Token Verification) ====================
// ==================== EMAIL + PASSWORD LOGIN (Firebase Token Verification) ====================
const emailDirectLogin = async (req, res) => {
    try {
        const { email, idToken } = req.body;

        console.log('📧 [emailDirectLogin] Request received:', { 
            email, 
            hasIdToken: !!idToken,
            idTokenLength: idToken ? idToken.length : 0
        });

        if (!email) {
            console.log('❌ Email missing');
            return res.status(400).json({ success: false, message: 'Email is required' });
        }

        if (!idToken) {
            console.log('❌ idToken missing');
            return res.status(400).json({ success: false, message: 'Authentication token is required' });
        }

        const formattedEmail = email.toLowerCase().trim();

        // Step 1: Verify Firebase ID Token
        let decodedToken;
        try {
            console.log('🔐 Verifying Firebase ID token...');
            decodedToken = await admin.auth().verifyIdToken(idToken);
            console.log('✅ Token verified successfully:', { 
                uid: decodedToken.uid, 
                email: decodedToken.email 
            });
        } catch (tokenError) {
            console.error('❌ Token verification failed:', tokenError.code, tokenError.message);
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired authentication token. Please try again.'
            });
        }

        // Step 2: Verify email matches token
        if (decodedToken.email?.toLowerCase() !== formattedEmail) {
            console.log('❌ Email mismatch:', { tokenEmail: decodedToken.email, requestEmail: formattedEmail });
            return res.status(401).json({
                success: false,
                message: 'Email mismatch'
            });
        }

        // Step 3: Find user in database by email or firebaseUid
        let dbUser = await User.findOne({ 
            $or: [
                { email: formattedEmail },
                { firebaseUid: decodedToken.uid }
            ]
        });

        console.log('🔍 DB user lookup:', dbUser ? `Found - ${dbUser._id}` : 'NOT FOUND');

        if (!dbUser) {
            return res.status(404).json({ 
                success: false,
                message: 'Account not found in database. Please register first.' 
            });
        }

        // Step 4: Update firebaseUid if missing or different
        if (!dbUser.firebaseUid || dbUser.firebaseUid !== decodedToken.uid) {
            console.log('📝 Updating firebaseUid for user:', dbUser._id);
            dbUser.firebaseUid = decodedToken.uid;
            await dbUser.save();
        }

        // ✅ Step 5: Fetch delivery partner info if exists
        const DeliveryPartner = require('../models/deliveryPartnerModel');
        let deliveryPartner = null;
        let needsRegistration = false;

        try {
            deliveryPartner = await DeliveryPartner.findOne({ user: dbUser._id })
                .select('_id name mobileNumber photo vehicleNumber vehicleType status online');
            
            if (deliveryPartner) {
                console.log('✅ Delivery partner found:', deliveryPartner._id);
            } else {
                console.log('⚠️ No delivery partner profile found - needs registration');
                needsRegistration = true;
            }
        } catch (dpError) {
            console.error('⚠️ Error fetching delivery partner:', dpError);
            // Non-critical - continue login even if delivery partner fetch fails
        }

        // Step 6: Generate JWT token and set cookie
        const token = generateToken(dbUser);
        setTokenCookie(res, token);

        console.log('✅ [emailDirectLogin] Login successful:', dbUser._id);

        // ✅ Step 7: Build response with delivery partner info
        const response = {
            success: true,
            message: 'Login successful',
            token, // Include token in response for client-side storage
            data: {
                id: dbUser._id,
                username: dbUser.username,
                email: dbUser.email,
                phone: dbUser.phone,
                firebaseUid: dbUser.firebaseUid,
                role: dbUser.role
            },
            needsRegistration
        };

        // ✅ Add delivery partner data if exists
        if (deliveryPartner) {
            response.deliveryPartner = {
                _id: deliveryPartner._id,
                id: deliveryPartner._id, // Both for compatibility
                name: deliveryPartner.name,
                mobileNumber: deliveryPartner.mobileNumber,
                photo: deliveryPartner.photo,
                vehicleNumber: deliveryPartner.vehicleNumber,
                vehicleType: deliveryPartner.vehicleType,
                status: deliveryPartner.status,
                online: deliveryPartner.online
            };
        }

        return res.json(response);

    } catch (error) {
        console.error('❌ [emailDirectLogin] Unexpected error:', error);
        return res.status(500).json({ 
            success: false, 
            message: 'Server error occurred. Please try again.' 
        });
    }
};

// ==================== PHONE DIRECT LOGIN (No OTP) ====================
const phoneDirectLogin = async (req, res) => {
    try {
        const { phone } = req.body;

        console.log('📱 [phoneDirectLogin] Request:', { phone });

        if (!phone) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }

        const formattedPhone = String(phone).replace(/\D/g, "").slice(-10);

        if (formattedPhone.length !== 10) {
            return res.status(400).json({ success: false, message: 'Invalid phone number' });
        }

        const { dbUser, firebaseUser, existsInBoth, existsInNeither } = await checkPhoneUser(formattedPhone);

        console.log('🔍 Phone user check:', { 
            existsInBoth, 
            existsInNeither, 
            dbUser: dbUser?._id, 
            firebaseUser: firebaseUser?.uid 
        });

        if (existsInNeither) {
            return res.status(404).json({ 
                success: false,
                message: 'Phone number not registered. Please sign up first.' 
            });
        }

        if (!existsInBoth) {
            return res.status(400).json({
                success: false,
                message: 'Account data is inconsistent. Please register again.',
                inconsistent: true
            });
        }

        // SECURITY: Verify deviceToken for direct login
        const deviceToken = req.cookies.deviceToken;
        if (!deviceToken) {
            return res.status(401).json({ 
                success: false, 
                message: 'Device not recognized. Please sign in with OTP first.' 
            });
        }

        try {
            const decoded = jwt.verify(deviceToken, process.env.JWT_SECRET);
            if (decoded.phone !== formattedPhone && String(decoded.userId) !== String(dbUser._id)) {
                return res.status(401).json({ success: false, message: 'Device token mismatch' });
            }

            const device = await Device.findOne({ deviceToken, userId: dbUser._id, isTrusted: true });
            if (!device) {
                return res.status(401).json({ success: false, message: 'Device not trusted' });
            }
        } catch (err) {
            return res.status(401).json({ success: false, message: 'Invalid device session' });
        }

        const token = generateToken(dbUser);
        setTokenCookie(res, token);

        console.log('  [phoneDirectLogin] Trusted device login successful:', dbUser._id);

        return res.json({
            success: true,
            message: 'Login successful',
            token,
            user: {
                id: dbUser._id,
                username: dbUser.username,
                email: dbUser.email,
                phone: dbUser.phone,
                firebaseUid: dbUser.firebaseUid,
                role: dbUser.role
            }
        });

    } catch (error) {
        console.error('❌ [phoneDirectLogin] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== CLEANUP INCONSISTENT USER ====================
const cleanupInconsistentUser = async (req, res) => {
    try {
        const { email, phone } = req.body;

        if (!email && !phone) {
            return res.status(400).json({ success: false, message: 'Email or phone required' });
        }

        let cleanedUp = false;

        if (email) {
            const formattedEmail = email.toLowerCase().trim();
            
            const dbUser = await User.findOne({ email: formattedEmail });
            if (dbUser) {
                await User.findByIdAndDelete(dbUser._id);
                cleanedUp = true;
            }
            
            try {
                const firebaseUser = await admin.auth().getUserByEmail(formattedEmail);
                await admin.auth().deleteUser(firebaseUser.uid);
                cleanedUp = true;
            } catch (error) {
                if (error.code !== 'auth/user-not-found') {
                    console.error('Firebase delete error:', error);
                }
            }
        }

        if (phone) {
            const formattedPhone = String(phone).replace(/\D/g, "").slice(-10);
            const phoneWithCode = `+91${formattedPhone}`;
            
            const dbUser = await User.findOne({ phone: phoneWithCode });
            if (dbUser) {
                await User.findByIdAndDelete(dbUser._id);
                cleanedUp = true;
            }
            
            try {
                const firebaseUser = await admin.auth().getUserByPhoneNumber(phoneWithCode);
                await admin.auth().deleteUser(firebaseUser.uid);
                cleanedUp = true;
            } catch (error) {
                if (error.code !== 'auth/user-not-found') {
                    console.error('Firebase delete error:', error);
                }
            }
        }

        return res.json({
            success: true,
            message: cleanedUp ? 'User data cleaned up. You can now register again.' : 'No user data found.'
        });

    } catch (error) {
        console.error('[cleanupInconsistentUser] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

// ==================== PROFILE MANAGEMENT ====================
const getProfile = async (req, res) => {
    try {
        let user = await User.findById(req.user.id).select('-password');
        
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user = user.toObject();
        
        // ✅ Fetch delivery partner info (wrapped in try-catch for safety)
        try {
            const deliveryPartner = await DeliveryPartner.findOne({ user: user._id })
                .select('_id name mobileNumber photo vehicleNumber vehicleType status online')
                .lean(); // Use .lean() for better performance
            
            if (deliveryPartner) {
                user.deliveryPartner = {
                    _id: deliveryPartner._id,
                    id: deliveryPartner._id,
                    name: deliveryPartner.name,
                    mobileNumber: deliveryPartner.mobileNumber,
                    photo: deliveryPartner.photo,
                    vehicleNumber: deliveryPartner.vehicleNumber,
                    vehicleType: deliveryPartner.vehicleType,
                    status: deliveryPartner.status,
                    online: deliveryPartner.online
                };
                console.log('✅ Delivery partner attached to profile:', deliveryPartner._id);
            } else {
                console.log('⚠️ No delivery partner found for user:', user._id);
            }
        } catch (dpError) {
            // Don't fail the whole request if delivery partner fetch fails
            console.error('⚠️ Error fetching delivery partner (non-critical):', dpError.message);
        }

        // Fetch restaurant if owner
        try {
            const restaurant = await Restaurant.findOne({ owner: user._id }).lean();
            if (restaurant) {
                user.restaurantId = restaurant._id;
                console.log('✅ Restaurant attached to profile:', restaurant._id);
            }
        } catch (restError) {
            console.error('⚠️ Error fetching restaurant (non-critical):', restError.message);
        }

        res.json({ success: true, data: user });
    } catch (error) {
        console.error('❌ [getProfile] Error:', error);
        res.status(500).json({ message: error.message || 'Failed to fetch profile' });
    }
};

const updateProfile = async (req, res) => {
    try {
        const { username, email } = req.body;
        const user = await User.findById(req.user.id);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user.username = username || user.username;
        
        if (email && !user.email) {
            user.email = email.toLowerCase().trim();
        }

        const updatedUser = await user.save();
        
        // ✅ Fetch delivery partner info for updated profile
        let deliveryPartner = null;
        try {
            deliveryPartner = await DeliveryPartner.findOne({ user: updatedUser._id })
                .select('_id name mobileNumber photo vehicleNumber vehicleType status online')
                .lean();
        } catch (dpError) {
            console.error('⚠️ Error fetching delivery partner:', dpError.message);
        }

        const token = generateToken(updatedUser);

        const response = {
            token,
            data: {
                id: updatedUser._id,
                username: updatedUser.username,
                email: updatedUser.email,
                phone: updatedUser.phone,
                role: updatedUser.role
            }
        };

        // ✅ Add delivery partner if exists
        if (deliveryPartner) {
            response.deliveryPartner = {
                _id: deliveryPartner._id,
                id: deliveryPartner._id,
                name: deliveryPartner.name,
                mobileNumber: deliveryPartner.mobileNumber,
                photo: deliveryPartner.photo,
                vehicleNumber: deliveryPartner.vehicleNumber,
                vehicleType: deliveryPartner.vehicleType,
                status: deliveryPartner.status,
                online: deliveryPartner.online
            };
        }

        res.json(response);
    } catch (error) {
        console.error('❌ [updateProfile] Error:', error);
        res.status(500).json({ message: error.message || 'Failed to update profile' });
    }
};

const uploadImage = async (req, res) => {
    try {
        if (!req.files || !req.files.image) {
            return res.status(400).json({ message: 'No image file uploaded' });
        }

        const imageFile = req.files.image;
        const uploadDir = path.join(__dirname, '../../uploads');

        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }

        const fileName = `${Date.now()}-${imageFile.name}`;
        const filePath = path.join(uploadDir, fileName);

        await imageFile.mv(filePath);

        const user = await User.findById(req.user.id);
        const imageUrl = `/uploads/${fileName}`;
        user.image = imageUrl;
        await user.save();

        res.json({ imageUrl });
    } catch (error) {
        console.error('[uploadImage]', error);
        res.status(500).json({ message: error.message });
    }
};

// ==================== SEND LOGIN OTP (Phone) ====================
const sendLoginOTP = async (req, res) => {
    try {
        const { phone } = req.body;

        if (!phone) {
            return res.status(400).json({ success: false, message: "Phone number is required" });
        }

        const formattedPhone = normalizePhone(phone);

        // 1. Check if user exists
        const { dbUser, existsInBoth } = await checkPhoneUser(formattedPhone);

        if (!existsInBoth) {
            return res.status(404).json({
                success: false,
                message: "Phone number not registered. Please sign up first."
            });
        }

        // 1.5 Check for Trusted Device
        const deviceToken = req.cookies.deviceToken;
        if (deviceToken) {
            try {
                const decoded = jwt.verify(deviceToken, process.env.JWT_SECRET);
                // Ensure token belongs to this phone/user
                if (decoded.phone === formattedPhone || String(decoded.userId) === String(dbUser._id)) {
                    const device = await Device.findOne({ deviceToken, userId: dbUser._id, isTrusted: true });
                    if (device) {
                        console.log(`[sendLoginOTP] Trusted device skip for ${formattedPhone}`);

                        // Authorize immediate skip in otpStore
                        otpStore.set(formattedPhone, {
                            otp: 'SKIPPED',
                            expiresAt: Date.now() + 5 * 60 * 1000, // Valid for 5 mins
                            attempts: 0,
                            type: 'login'
                        });

                        return res.json({
                            success: true,
                            canSkipOTP: true,
                            message: "Trusted device detected"
                        });
                    }
                }
            } catch (err) {
                console.log("[sendLoginOTP] Device token invalid/expired");
                // Continue to standard OTP flow
            }
        }

        // 2. Generate and store OTP
        const otp = generateOTP();
        otpStore.set(formattedPhone, {
            otp,
            expiresAt: Date.now() + 10 * 60 * 1000,
            attempts: 0,
            type: 'login'
        });

        console.log(`[sendLoginOTP] OTP for ${formattedPhone}: ${otp}`);

        // 3. Send SMS
        const smsResult = await sendSMSLoginOTP(formattedPhone, otp);

        if (!(smsResult?.ok === true || smsResult?.success === true || smsResult?.return === true)) {
            otpStore.delete(formattedPhone);
            return res.status(500).json({ success: false, message: "Failed to send OTP SMS" });
        }

        return res.json(buildOtpSuccessPayload("Login OTP sent successfully", smsResult));

    } catch (error) {
        console.error('[sendLoginOTP] Error:', error);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

// ==================== VERIFY LOGIN OTP ====================
const verifyLoginOTP = async (req, res) => {
    try {
        const { phone, otp, rememberDevice, deviceName } = req.body;

        if (!phone || !otp) {
            return res.status(400).json({ success: false, message: "Phone and OTP are required" });
        }

        const formattedPhone = normalizePhone(phone);
        console.log(`[verifyLoginOTP] Verifying for ${formattedPhone}. Current store keys:`, Array.from(otpStore.keys()));
        
        const storedData = otpStore.get(formattedPhone);
        console.log(`[verifyLoginOTP] Stored data for ${formattedPhone}:`, storedData);

        if (!storedData || storedData.type !== 'login') {
            return res.status(400).json({ success: false, message: "OTP expired or not found" });
        }

        if (Date.now() > storedData.expiresAt) {
            otpStore.delete(formattedPhone);
            return res.status(400).json({ success: false, message: "OTP expired" });
        }

        if (storedData.otp !== otp) {
            // Allow SKIPPED if stored in otpStore
            if (storedData.otp === 'SKIPPED' && otp === 'SKIPPED') {
                console.log(`[verifyLoginOTP] Authorized skip for ${formattedPhone}`);
            } else {
                storedData.attempts += 1;
                if (storedData.attempts >= 3) otpStore.delete(formattedPhone);
                return res.status(400).json({ success: false, message: "Invalid OTP" });
            }
        }

        // OTP Valid - Proceed to login logic
        // (Deletion moved to end of function to avoid race conditions)

        const { dbUser } = await checkPhoneUser(formattedPhone);
        if (!dbUser) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        // Handle "Remember Me" (Trusted Device)
        if (rememberDevice) {
            const deviceToken = jwt.sign({ userId: dbUser._id, phone: formattedPhone }, process.env.JWT_SECRET, { expiresIn: '365d' });

            await Device.findOneAndUpdate(
                { userId: dbUser._id, userAgent: req.headers['user-agent'] },
                {
                    deviceToken,
                    deviceName: deviceName || 'Generic Device',
                    ipAddress: req.ip,
                    lastLogin: new Date()
                },
                { upsert: true }
            );

            res.cookie('deviceToken', deviceToken, {
                httpOnly: true,
                secure: process.env.NODE_ENV === "production",
                sameSite: process.env.NODE_ENV === "production" ? "None" : "Lax",
                maxAge: 365 * 24 * 60 * 60 * 1000
            });
        }

        const token = generateToken(dbUser);
        setTokenCookie(res, token);
        
        // Final Clean up
        otpStore.delete(formattedPhone);

        console.log(`[verifyLoginOTP] ✅ Login successful for ${formattedPhone}. Returning token.`);
        return res.json({
            success: true,
            message: "Login successful",
            token,
            user: {
                id: dbUser._id,
                username: dbUser.username,
                email: dbUser.email,
                phone: dbUser.phone,
                role: dbUser.role
            }
        });

    } catch (error) {
        console.error('[verifyLoginOTP] Error:', error);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

// ==================== LOGOUT ALL DEVICES ====================
const logoutAllDevices = async (req, res) => {
    try {
        const userId = req.user.id;

        // Delete all trusted devices
        await Device.deleteMany({ userId });

        // Clear cookies
        res.clearCookie('token');
        res.clearCookie('deviceToken');

        return res.json({ success: true, message: "Logged out from all devices successfully" });
    } catch (error) {
        console.error('[logoutAllDevices] Error:', error);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

// ==================== LINK PHONE TO PROFILE ====================
const linkVerifiedPhoneToProfile = async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }

        const formattedPhone = normalizePhone(phone);
        const phoneWithCode = `+91${formattedPhone}`;

        // Verify that this phone was recently verified via OTP
        const verifiedData = verifiedContacts.get(formattedPhone);
        if (!verifiedData || !verifiedData.verified || verifiedData.type !== 'phone') {
            return res.status(400).json({ success: false, message: 'Phone number not verified. Please verify OTP first.' });
        }

        if (Date.now() > verifiedData.expiresAt) {
            verifiedContacts.delete(formattedPhone);
            return res.status(400).json({ success: false, message: 'Verification expired. Please verify OTP again.' });
        }

        // Check if phone is already linked to another account
        const existingUser = await User.findOne({ phone: phoneWithCode });
        if (existingUser && String(existingUser._id) !== String(req.user.id)) {
            return res.status(409).json({ success: false, message: 'Phone number already linked to another account' });
        }

        // Update user
        const user = await User.findById(req.user.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        user.phone = phoneWithCode;
        user.isPhoneVerified = true;
        await user.save();

        // Cleanup
        verifiedContacts.delete(formattedPhone);

        console.log(`✅ Phone ${phoneWithCode} linked to user ${user._id}`);

        return res.json({
            success: true,
            message: 'Phone number linked to profile successfully',
            user: {
                id: user._id,
                username: user.username,
                email: user.email,
                phone: user.phone,
                isPhoneVerified: user.isPhoneVerified
            }
        });

    } catch (error) {
        console.error('[linkVerifiedPhoneToProfile] Error:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
};

const logout = (req, res) => {
    res.clearCookie('token');
    res.json({ message: 'Logged out successfully' });
};

const transferToken = async (req, res) => {
    try {
        const token = req.cookies.token;

        if (!token) {
            return res.status(401).json({ message: 'No token found' });
        }

        jwt.verify(token, process.env.JWT_SECRET);
        setTokenCookie(res, token);

        res.json({ message: 'Token transferred successfully' });
    } catch (error) {
        console.error('[transferToken]', error);
        res.status(500).json({ message: error.message });
    }
};

module.exports = {
    sendOTP,
    verifyOTPOnly,
    completePhoneRegistration,
    linkVerifiedPhoneToProfile,
    sendEmailOTPHandler,
    verifyEmailOTPOnly,
    completeEmailRegistration,
    completeBusinessRegistration,
    googleAuth,
    emailDirectLogin,
    phoneDirectLogin,
    checkEmail,
    cleanupInconsistentUser,
    getProfile,
    updateProfile,
    uploadImage,
    logout,
    transferToken,
    sendLoginOTP,
    verifyLoginOTP,
    logoutAllDevices
};