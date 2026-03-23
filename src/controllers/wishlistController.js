const Menu = require("../models/menuModel");
const mongoose = require("mongoose");

/* ===========================
   GET WISHLIST PRODUCTS BY IDS
   =========================== */
const getWishlistProducts = async (req, res) => {
  try {
    const { productIds } = req.body;

    if (!productIds || !Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Product IDs are required",
      });
    }

    // Convert string IDs to ObjectIds
    const objectIds = productIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) {
      return res.json({
        success: true,
        data: [],
      });
    }

    // Fetch products with business info
    const products = await Menu.aggregate([
      {
        $match: {
          _id: { $in: objectIds },
        },
      },
      {
        $lookup: {
          from: "businesses",
          localField: "businessId",
          foreignField: "_id",
          as: "business",
        },
      },
      {
        $unwind: {
          path: "$business",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $project: {
          _id: 1,
          name: 1,
          description: 1,
          category: 1,
          subcategory: 1,
          photos: 1,
          totalPrice: 1,
          salePrice: 1,
          discountPercentage: 1,
          discountType: 1,
          discountValue: 1,
          discountAmountSaved: 1,
          unit: 1,
          unitValue: 1,
          inStock: 1,
          quantity: 1,
          rating: 1,
          reviews: 1,
          businessId: 1,
          businessName: "$business.name",
          businessType: "$business.type",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ]);

    // Create a map for quick lookup
    const productMap = {};
    products.forEach((product) => {
      productMap[product._id.toString()] = product;
    });

    // Return products in the same order as requested
    const orderedProducts = productIds
      .map((id) => productMap[id])
      .filter((product) => product !== undefined);

    res.json({
      success: true,
      data: orderedProducts,
    });
  } catch (error) {
    console.error("Get wishlist products error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch wishlist products",
    });
  }
};

/* ===========================
   GET SINGLE PRODUCT FOR WISHLIST
   =========================== */
const getProductById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID",
      });
    }

    const product = await Menu.findById(id).populate(
      "businessId",
      "name type status"
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    res.json({
      success: true,
      data: {
        _id: product._id,
        name: product.name,
        description: product.description,
        category: product.category,
        subcategory: product.subcategory,
        photos: product.photos || [],
        totalPrice: product.totalPrice,
        salePrice: product.salePrice,
        discountPercentage: product.discountPercentage,
        discountType: product.discountType,
        discountValue: product.discountValue,
        discountAmountSaved: product.discountAmountSaved,
        unit: product.unit,
        unitValue: product.unitValue,
        inStock: product.inStock,
        quantity: product.quantity,
        rating: product.rating,
        reviews: product.reviews,
        businessId: product.businessId?._id,
        businessName: product.businessId?.name || "",
        businessType: product.businessId?.type || "",
      },
    });
  } catch (error) {
    console.error("Get product by ID error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch product",
    });
  }
};

module.exports = {
  getWishlistProducts,
  getProductById,
};