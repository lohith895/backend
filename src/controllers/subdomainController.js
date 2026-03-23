const Business = require("../models/businessModel");
const moment = require("moment-timezone");

// implementation using Business model only:
const resolveSubdomain = async (req, res) => {
  try {
    const { subdomain } = req.params;
    const business = await Business.findOne({ subdomain, status: "published" });
    if (!business) return res.status(404).json({ error: "Business not found" });
    res.json({
      type: business.type,
      id: business._id,
      name: business.name,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

// Get business details by subdomain for footer
const getBusinessBySubdomain = async (req, res) => {
  try {
    const { subdomain } = req.params;
    const business = await Business.findOne({
      subdomain,
      status: "published",
    }).select(
      "name type address contact contactNumber phone description serviceType location deliveryHandledBy paymentModesAccepted gstRegistrationType gstNumber operatingHours"
    );

    if (!business) return res.status(404).json({ error: "Business not found" });

    // derive payment modes if missing
    const stLower = (business.serviceType || '').toLowerCase();
    let pmodes = Array.isArray(business.paymentModesAccepted) ? business.paymentModesAccepted : [];
    if (pmodes.length === 0) {
      if (stLower === 'pickup') pmodes = ['PICKUP_COD'];
      else if (stLower === 'delivery') pmodes = ['DELIVERY_COD'];
      else if (stLower === 'both') pmodes = ['PICKUP_COD', 'DELIVERY_COD'];
      else pmodes = ['PICKUP_COD'];
    }

    const now = moment().tz("Asia/Kolkata");
    const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const currentDay = days[now.day()];
    const todaySlot = business?.operatingHours?.timeSlots?.[currentDay];
    const normalizedOperatingHours = {
      openTime:
        todaySlot?.openTime ||
        business?.operatingHours?.defaultOpenTime ||
        null,
      closeTime:
        todaySlot?.closeTime ||
        business?.operatingHours?.defaultCloseTime ||
        null,
    };

    res.json({
      ...business.toObject(),
      type: business.type || null,
      operatingHours: normalizedOperatingHours,
      paymentModesAccepted: pmodes,
    });
    
  } catch (err) {
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

module.exports = { resolveSubdomain, getBusinessBySubdomain };
