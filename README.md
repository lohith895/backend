<div align="center">

# 🛒 ShopAtB2B: Marketplace Backend API

**Node.js / Express backend for a multi-vendor marketplace covering grocery, restaurants, pharmacy and retail, with real-time orders, delivery partners and Razorpay payments.**

![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB_+_Mongoose-47A248?style=flat-square&logo=mongodb&logoColor=white)
![Socket.io](https://img.shields.io/badge/Socket.io-010101?style=flat-square&logo=socketdotio&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase_Admin-FFCA28?style=flat-square&logo=firebase&logoColor=black)
![Razorpay](https://img.shields.io/badge/Razorpay-0C2451?style=flat-square&logo=razorpay&logoColor=white)
![AWS](https://img.shields.io/badge/AWS_S3-232F3E?style=flat-square&logo=amazonwebservices&logoColor=white)
![PM2](https://img.shields.io/badge/PM2-2B037A?style=flat-square&logo=pm2&logoColor=white)

Built during my traineeship at **B2B Infotech Pvt. Ltd.** · Mobile client: [Customer_app-](https://github.com/lohith895/Customer_app-)

</div>

---

## 📖 Overview

ShopAtB2B connects local businesses (stores, restaurants, pharmacies, suppliers) with customers and delivery partners. This repository is the central REST + WebSocket API that serves the customer app, business dashboards and delivery-partner flows.

---

## ✨ Features

| Domain | Highlights |
|---|---|
| **Auth & Roles** | JWT auth, Firebase Admin, role middleware for customers, businesses / restaurants, delivery partners and admins |
| **Catalogue** | Categories, products, restaurant menus, barcode lookup, suppliers, tax configuration |
| **Search** | Multilingual search with **English ↔ Telugu transliteration** and phonetic keys, typo tolerance (Levenshtein), language detection |
| **Commerce** | Cart, cart offers, promo codes, flash sales, wishlist, saved stores, customer addresses |
| **Orders** | Order lifecycle, returns, customer requests, feedback; **real-time updates over Socket.io** |
| **Delivery** | Delivery-partner onboarding and assignment, geolocation and distance (geolib) |
| **Payments** | **Razorpay** payments, plus **Razorpay Technology Partner OAuth** for paying vendors directly |
| **Messaging** | WhatsApp Business API notifications, SMS, email (Nodemailer) |
| **Media & Docs** | Image uploads to Cloudinary / AWS S3, PDF invoices (PDFKit) |
| **Multi-tenant** | Store subdomains for businesses |

---

## 🏗️ Architecture

```mermaid
flowchart LR
    APP[Flutter customer app] -->|REST + JWT| API[Express API]
    WEB[Business / admin web] -->|REST| API
    APP <-->|Socket.io| API
    API --> DB[(MongoDB)]
    API --> RZP[Razorpay]
    API --> WA[WhatsApp Business API]
    API --> CDN[Cloudinary / AWS S3]
    API --> FB[Firebase Admin]
```

### API groups

`/api/auth` · `/api/products` · `/api/categories` · `/api/menu` · `/api/restaurants` · `/api/search` · `/api/cart` · `/api/cart-offers` · `/api/offers` · `/api/promocodes` · `/api/flashsales` · `/api/wishlist` · `/api/saved-stores` · `/api/customer-address` · `/api/orders` · `/api/returns` · `/api/customer-requests` · `/api/feedback` · `/api/delivery-partner` · `/api/partners` · `/api/suppliers` · `/api/payments` · `/api/tax` · `/api/barcode` · `/api/location` · `/api/subdomain` · `/api/settings` · `/api/whatsapp` · `/api/images`

---

## 🚀 Getting Started

```bash
npm install
# create .env with: MongoDB URI, JWT secret, Razorpay, WhatsApp, Cloudinary / AWS, Firebase credentials
npm run dev              # nodemon, http://localhost:5000
```

**Production:** run with PM2 (`ecosystem.config.js`) behind Nginx on AWS.

Setup guides: [`WHATSAPP_SETUP.md`](WHATSAPP_SETUP.md) · [`OAUTH_TECH_PARTNER_SETUP.md`](OAUTH_TECH_PARTNER_SETUP.md)

---

## 📁 Structure

```
src/
├── controllers/   # auth, product, category, menu, cart, order, payment, partner, delivery, search…
├── models/        # Mongoose schemas
├── routes/        # Express routers
├── middleware/    # auth, admin, restaurant, delivery-partner guards
├── config/        # db, cloudinary
└── utils/         # search-key builder, SMS, helpers
lib/razorpay.js    # Razorpay client
scripts/           # Data back-fills (search keys, Telugu phonetic names)
seeds/             # Category seed data
server.js          # App + Socket.io bootstrap
```

---

## 👨‍💻 Author

**Appala Lohith Venkata Guptha**, Software Engineer
[Portfolio](https://alohith-portfolio.vercel.app/) · [GitHub](https://github.com/lohith895)
