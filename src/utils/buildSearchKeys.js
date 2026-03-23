const { transliterate } = require("transliteration");
const translateText = require("./translateText");

/* ---------------- Helpers ---------------- */

function isTranslatable(text = "") {
  if (text.length > 60) return false;
  if (/^[A-Z0-9\s]+$/.test(text)) return false; // brands like PEARS
  return true;
}


function hasTelugu(text = "") {
  return /[\u0C00-\u0C7F]/.test(text);
}

function isEnglish(text = "") {
  return /^[a-zA-Z0-9\s.,'-]+$/.test(text);
}

function normalize(text = "") {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u0C00-\u0C7F ]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/* ---------------- MAIN ---------------- */

async function buildSearchKeys(name = "", existingKeys = []) {
  const keys = new Set((existingKeys || []).map(normalize));
  if (!name) return Array.from(keys);

  /* =================================================
     🟢 TELUGU INPUT → TELUGU + ENGLISH
  ================================================= */

  let enMeaning = null;
if (isTranslatable(name)) {
  enMeaning = await translateText(name, "en");
}

  if (hasTelugu(name)) {
    const cleanTe = normalize(name);

    // 1️⃣ Telugu original
    keys.add(cleanTe);

    // 2️⃣ Telugu tokens
    cleanTe.split(" ").forEach(w => w.length > 1 && keys.add(w));

    // 3️⃣ Telugu → English MEANING (API)
    const enMeaning = await translateText(name, "en");
    if (enMeaning) {
      const cleanEn = normalize(enMeaning);
      keys.add(cleanEn);

      cleanEn.split(" ").forEach(w => w.length > 1 && keys.add(w));
    }

    // 4️⃣ Telugu → English PRONUNCIATION
    const teToEnSound = normalize(transliterate(name));
    if (teToEnSound) keys.add(teToEnSound);

    return Array.from(keys);
  }

  /* =================================================
     🔵 ENGLISH INPUT → ENGLISH + TELUGU
  ================================================= */
  if (isEnglish(name)) {
    const cleanEn = normalize(name);

    // 1️⃣ English original
    keys.add(cleanEn);

    // 2️⃣ English tokens
    cleanEn.split(" ").forEach(w => w.length > 1 && keys.add(w));

    // 3️⃣ English → Telugu MEANING (API)
    const teMeaning = await translateText(name, "te");
    if (teMeaning) {
      const cleanTe = normalize(teMeaning);
      keys.add(cleanTe);

      cleanTe.split(" ").forEach(w => w.length > 1 && keys.add(w));

      // 4️⃣ Telugu pronunciation in English
      const teToEnSound = normalize(transliterate(teMeaning));
      if (teToEnSound) keys.add(teToEnSound);
    }

    // 5️⃣ English pronunciation in Telugu
    const enToTeSound = normalize(transliterate(name, { to: "te" }));
    if (enToTeSound) keys.add(enToTeSound);

    return Array.from(keys);
  }

  return Array.from(keys);
}

module.exports = buildSearchKeys;
