const Business = require("../models/businessModel");

exports.calculateTax = async (req, res) => {
  try {
    const { businessId, subtotal, customerAddress } = req.body;

    // 🛑 Basic safety checks
    if (!businessId || !subtotal) {
      return res.json({
        success: true,
        data: { salesTax: 0, taxLabel: "" }
      });
    }

    const business = await Business.findById(businessId).lean();

    // 🛑 Business not found or not USA
    if (
      !business ||
      business.country !== "usa" ||
      !business.taxConfig?.enabled
    ) {
      return res.json({
        success: true,
        data: { salesTax: 0, taxLabel: "" }
      });
    }

    const { taxConfig } = business;

    // 🛑 Missing required tax data
    if (
      taxConfig.country !== "usa" ||
      !taxConfig.state ||
      taxConfig.taxPercentage == null
    ) {
      return res.json({
        success: true,
        data: { salesTax: 0, taxLabel: "" }
      });
    }

    // 🧮 Calculate sales tax
    const salesTax = Number(
      ((Number(subtotal) * taxConfig.taxPercentage) / 100).toFixed(2)
    );

    const taxLabel =
      taxConfig.label ||
      `${taxConfig.state} Sales Tax (${taxConfig.taxPercentage}%)`;

    return res.json({
      success: true,
      data: {
        salesTax,
        taxPercentage: taxConfig.taxPercentage,
        taxLabel
      }
    });

  } catch (err) {
    console.error("Tax calculation error:", err);
    return res.status(500).json({
      success: false,
      message: "Tax calculation failed"
    });
  }
};
