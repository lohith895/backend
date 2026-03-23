const Menu = require("../models/menuModel");
const Order = require("../models/orderModel");
const Business = require("../models/businessModel");



const MASTER_BUSINESS_NAME = "master business"; 

let MASTER_BUSINESS_ID = null;

async function getMasterBusinessId() {
  if (MASTER_BUSINESS_ID) return MASTER_BUSINESS_ID;

  const masterBiz = await Business.findOne({
    name: new RegExp(`^${MASTER_BUSINESS_NAME}$`, "i"),
  }).select("_id");

  if (!masterBiz) {
    throw new Error(
      `Master business not found with name "${MASTER_BUSINESS_NAME}". ` +
        `Please create it or update MASTER_BUSINESS_NAME.`
    );
  }

  MASTER_BUSINESS_ID = masterBiz._id;
  return MASTER_BUSINESS_ID;
}

function getBusinessTypeFromDoc(doc) {
  if (!doc) return "all";
  return doc.businessType || doc.type || "all";
}

/* ------------------------------------------------------
   SCAN BARCODE → GET PRODUCT
------------------------------------------------------ */
exports.getBarcode = async (req, res) => {
  try {
    const code = req.params.code;
    const businessId = req.restaurant._id;

    // Product in THIS business
    const storeProduct = await Menu.findOne({
      barcode: code,
      businessId,
    });

    if (storeProduct) {
      return res.json({
        success: true,
        product: storeProduct,
        scope: "STORE", // 👈 IMPORTANT
      });
    }

    // Product exists in SOME OTHER business
    const globalProduct = await Menu.findOne({
      barcode: code,
      businessId: { $ne: businessId },
    });

    if (globalProduct) {
      return res.json({
        success: true,
        product: globalProduct,
        scope: "GLOBAL", // 👈 IMPORTANT
      });
    }

    // Product nowhere
    return res.json({
      success: true,
      product: null,
      scope: "NEW",
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false });
  }
};

// exports.saveBarcodeProduct = async (req, res) => {
//   try {
//     const businessId = req.restaurant._id;

//     const {
//       barcode,
//       name,
//       totalPrice,
//       category,
//       subcategory,
//       quantity,
//       unit,
//       description,
//     } = req.body;

//     if (!barcode || !name || !totalPrice) {
//       return res.status(400).json({
//         success: false,
//         message: "barcode, name, totalPrice are required",
//       });
//     }

//     const product = await Menu.findOneAndUpdate(
//       { businessId, barcode },       // 🔒 UNIQUE KEY
//       {
//         $set: {
//           name,
//           totalPrice: Number(totalPrice),
//           category,
//           subcategory,
//           quantity: Number(quantity || 0),
//           unit,
//           description,
//           inStock: true,
//         },
//       },
//       {
//         new: true,
//         upsert: true,               // 🔥 THIS LINE FIXES EVERYTHING
//       }
//     );

//     return res.json({
//       success: true,
//       product,
//     });

//   } catch (err) {
//     console.error("Save barcode product error:", err);
//     return res.status(500).json({
//       success: false,
//       message: "Failed to save product",
//     });
//   }
// };


/* ------------------------------------------------------
   ADD NEW PRODUCT WITH BARCODE
------------------------------------------------------ */
exports.addBarcodeProduct = async (req, res) => {
  try {
    const businessId = req.restaurant._id;

    const {
      barcode,
      name,
      totalPrice,
      category,
      subcategory,
      quantity,
      unit,
      description,
    } = req.body;

    if (!barcode || !name || !totalPrice) {
      return res.status(400).json({
        success: false,
        message: "barcode, name, totalPrice are required",
      });
    }

    // 🔥 SINGLE SOURCE OF TRUTH
    const product = await Menu.findOneAndUpdate(
      { businessId, barcode }, // 🔒 unique per business
      {
        $set: {
          name,
          totalPrice: Number(totalPrice),
          category: (category || "uncategorized").toLowerCase(),
          subcategory: (subcategory || "general").toLowerCase(),
          quantity: Number(quantity || 0),
          unit: unit || "piece",
          description: description || "",
          inStock: true,
        },
      },
      {
        new: true,
        upsert: true, // ✅ CREATE OR UPDATE
      }
    );

    return res.json({
      success: true,
      product,
    });

  } catch (err) {
    console.error("Add barcode product error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to save product",
    });
  }
};


/* ------------------------------------------------------
   UPDATE EXISTING BARCODE PRODUCT
------------------------------------------------------ */
exports.updateBarcodeProduct = async (req, res) => {
  try {
    const businessId = req.restaurant._id;

    const {
      barcode,
      name,
      totalPrice,
      category,
      subcategory,
      quantity,
      unit,
      description,
    } = req.body;

    if (!barcode) {
      return res.status(400).json({
        success: false,
        message: "Barcode is required",
      });
    }

    // 🔥 UPDATE OR INSERT BASED ON BARCODE + BUSINESS
    const product = await Menu.findOneAndUpdate(
      { businessId, barcode }, // ✅ KEY CHANGE
      {
        $set: {
          name,
          totalPrice: Number(totalPrice),
          category,
          subcategory,
          quantity: Number(quantity || 0),
          unit,
          description,
          inStock: true,
        },
      },
      {
        new: true,
        upsert: true, // ✅ ADD TO INVENTORY IF NOT EXISTS
      }
    );

    return res.json({
      success: true,
      product,
    });

  } catch (err) {
    console.error("Update barcode product error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to save product",
    });
  }
};



/* ------------------------------------------------------
   DELETE BARCODE PRODUCT 
------------------------------------------------------ */
exports.deleteBarcodeProduct = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    const productId = req.params.id;

    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: "Business ID missing",
      });
    }

    const deleted = await Menu.findOneAndDelete({
      _id: productId,
      businessId,
    });

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    return res.json({
      success: true,
      message: "Product deleted successfully",
    });
  } catch (err) {
    console.error("Error deleting product:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to delete product",
      error: err.message,
    });
  }
};

/* ------------------------------------------------------
   CREATE ORDER FROM BARCODE SCANS (INSTORE ORDER)
------------------------------------------------------ */
exports.placeBarcodeOrder = async (req, res) => {
  try {
    const restaurant = req.restaurant;
    const user = req.user;

    if (!restaurant) {
      return res.status(400).json({
        success: false,
        message: "Restaurant not found",
      });
    }

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }

    const { items } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Order must contain items",
      });
    }

    const detailedItems = await Promise.all(
      items.map(async (it) => {
        const product = await Menu.findById(it.productId);

        if (!product) throw new Error("Product not found");

        const qty = Number(it.quantity ?? 1);

        return {
          itemId: product._id,
          name: product.name,
          quantity: qty,
          totalPrice: product.totalPrice,
          foodType: product.foodType,
          lineKind: "standard",
          unitPrice: product.totalPrice,
          lineTotal: product.totalPrice * qty,
          meta: {
            loose: product.loose,
            unit: product.unit,
            customQuantityOptions: product.customQuantityOptions || [],
          },
        };
      })
    );

    const subtotalAmount = detailedItems.reduce(
      (sum, it) => sum + it.lineTotal,
      0
    );

    const order = await Order.create({
      user: user.id,
      customerName: "Walk-in Customer",
      customerPhone: 0,
      items: detailedItems,
      subtotalAmount,
      deliveryCharge: 0,
      paymentGatewaySurcharge: 0,
      gstOnPaymentSurcharge: 0,
      paymentGatewaySurchargePercent: 2,
      gstOnPaymentSurchargePercent: 18,
      gstAmount: 0,
      gstPercentage: 0,
      totalAmount: subtotalAmount,
      paymentMethod: "PICKUP_COD",
      paymentStatus: "PENDING",
      status: "INSTORE_ORDER",
      restaurantId: restaurant._id,
      restaurantName: restaurant.name,
      orderType: "pickup",
      deliveryTime: 0,
    });

    return res.json({
      success: true,
      message: "Barcode order placed successfully",
      order,
    });
  } catch (err) {
    console.error("Barcode Order Error:", err);
    return res.status(500).json({
      success: false,
      message: "Order creation failed",
      error: err.message,
    });
  }
};
