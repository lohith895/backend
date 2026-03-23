const CustomerAddress = require('../models/customerAddress');

// ------------------------------
// Get all addresses for a user
// ------------------------------
const getAllAddresses = async (req, res) => {
  try {
    const addresses = await CustomerAddress.find({ userId: req.user.id })
      .sort({ isDefault: -1 });

    res.json(addresses);
  } catch (error) {
    console.error('[customerAddressController.js][getAllAddresses]', error);
    res.status(500).json({ message: error.message });
  }
};

// ------------------------------
// Create new address (FIXED)
// ------------------------------
const createAddress = async (req, res) => {
  try {
    const { isDefault, latitude, longitude, ...addressData } = req.body;

    // Unset previous defaults if this one is default
    if (isDefault) {
      await CustomerAddress.updateMany(
        { userId: req.user.id, isDefault: true },
        { isDefault: false }
      );
    }

    // Always save valid GeoJSON (IMPORTANT FIX)
    const location = {
      type: "Point",
      coordinates:
        typeof latitude === "number" && typeof longitude === "number"
          ? [Number(longitude), Number(latitude)]
          : [0, 0], // fallback to avoid MongoDB geo error
    };

    const address = new CustomerAddress({
      ...addressData,
      userId: req.user.id,
      isDefault: isDefault || false,
      location
    });

    const newAddress = await address.save();
    res.status(201).json(newAddress);
  } catch (error) {
    console.error('[customerAddressController.js][createAddress]', error);
    res.status(400).json({ message: error.message });
  }
};

// ------------------------------
// Update an address (FIXED)
// ------------------------------
const updateAddress = async (req, res) => {
  try {
    const { isDefault, latitude, longitude, ...updateData } = req.body;

    const address = await CustomerAddress.findOne({
      _id: req.params.id,
      userId: req.user.id
    });

    if (!address) {
      return res.status(404).json({ message: 'Address not found' });
    }

    // Handle default flag
    if (isDefault) {
      await CustomerAddress.updateMany(
        { userId: req.user.id, isDefault: true, _id: { $ne: req.params.id } },
        { isDefault: false }
      );
    }

    // Update basic fields
    Object.assign(address, updateData);
    address.isDefault = isDefault || false;

    // Always ensure location is valid GeoJSON (IMPORTANT FIX)
    if (latitude != null && longitude != null) {
      address.location = {
        type: "Point",
        coordinates: [Number(longitude), Number(latitude)],
      };
    } else if (
      !address.location ||
      !Array.isArray(address.location.coordinates)
    ) {
      address.location = { type: "Point", coordinates: [0, 0] };
    }

    const updatedAddress = await address.save();
    res.json(updatedAddress);
  } catch (error) {
    console.error('[customerAddressController.js][updateAddress]', error);
    res.status(400).json({ message: error.message });
  }
};

// ------------------------------
// Delete an address
// ------------------------------
const deleteAddress = async (req, res) => {
  try {
    const address = await CustomerAddress.findOneAndDelete({
      _id: req.params.id,
      userId: req.user.id
    });

    if (!address) {
      return res.status(404).json({ message: 'Address not found' });
    }

    res.json({ message: 'Address deleted successfully' });
  } catch (error) {
    console.error('[customerAddressController.js][deleteAddress]', error);
    res.status(500).json({ message: error.message });
  }
};

// ------------------------------
// Set address as default
// ------------------------------
const setDefaultAddress = async (req, res) => {
  try {
    const address = await CustomerAddress.findOne({
      _id: req.params.id,
      userId: req.user.id
    });

    if (!address) {
      return res.status(404).json({ message: 'Address not found' });
    }

    // Unset others
    await CustomerAddress.updateMany(
      { userId: req.user.id, isDefault: true, _id: { $ne: req.params.id } },
      { isDefault: false }
    );

    address.isDefault = true;
    const updatedAddress = await address.save();

    res.json(updatedAddress);
  } catch (error) {
    console.error('[customerAddressController.js][setDefaultAddress]', error);
    res.status(400).json({ message: error.message });
  }
};

module.exports = {
  getAllAddresses,
  createAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress
};
