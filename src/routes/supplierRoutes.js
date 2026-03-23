const express = require("express");
const router = express.Router();

const {
  getSuppliers,
  getNewStores,
} = require("../controllers/supplierController");

router.get("/", getSuppliers);
router.get("/new", getNewStores);

module.exports = router;
