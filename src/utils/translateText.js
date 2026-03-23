const axios = require("axios");

const API_KEY = process.env.GOOGLE_TRANSLATE_KEY;

// 🔥 simple in-memory cache
const cache = new Map();

async function translateText(text, target = "en") {
  if (!text || !text.trim()) return null;

  const key = `${text}__${target}`;
  if (cache.has(key)) {
    return cache.get(key);
  }
  try {
    const res = await axios.post(
      `https://translation.googleapis.com/language/translate/v2?key=${API_KEY}`,
      {
        q: text,
        target,
        format: "text",
      },
      { timeout: 5000 }
    );

    const translated = res.data.data.translations[0].translatedText;

    // ✅ cache result
    cache.set(key, translated);

    return translated;
  } catch (error) {
    console.error(
      "❌ Translation failed:",
      error.response?.data || error.message
    );
    return null;
  }
}

module.exports = translateText;
