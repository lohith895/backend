exports.convertCurrency = (priceInINR, country) => {
  if (!country) {
    return { price: priceInINR, currency: "INR" };
  }

  const c = country.toLowerCase();

  // If US customer → show price with $ sign but DO NOT CONVERT
  if (c === "usa" || c === "united states" || c === "us") {
    return {
      price: priceInINR,   // <-- SAME PRICE, NO CONVERSION
      currency: "USD"      // <-- Only change currency label
    };
  }

  // Default: India
  return {
    price: priceInINR,
    currency: "INR"
  };
};
