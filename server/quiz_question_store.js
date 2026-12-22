// Persistent Quiz question bank. Built-in defaults live in quiz_questions.js;
// once the quiz admin panel saves changes they are stored in DATA_DIR/quiz_questions.json
// and the built-in file only acts as a fallback / first-run seed.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const quizQuestions = require("./quiz_questions.js");

const MAX_QUESTIONS = 500;
const EDITABLE_CATEGORIES = ["iq", "math"];
const MAX_TEXT_LEN = 500;
const MAX_OPTION_LEN = 250;
const MAX_EXPLANATION_LEN = 1000;

function cleanText(value, maxLen) {
  return String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeCategory(value) {
  const c = String(value || "").trim().toLowerCase();
  return EDITABLE_CATEGORIES.includes(c) ? c : "";
}

function cloneQuestion(q) {
  return {
    id: String(q.id),
    category: q.category === "math" ? "math" : "iq",
    text: String(q.text || ""),
    options: Array.isArray(q.options) ? q.options.map((o) => String(o)) : [],
    correct: Number(q.correct) || 0,
    explanation: String(q.explanation || ""),
  };
}

function validateQuestionInput(input, { selfId = "" } = {}) {
  const src = input && typeof input === "object" ? input : {};
  const category = normalizeCategory(src.category);
  if (!category) {
    return { ok: false, status: 400, error: "دستهٔ سؤال باید «هوش و معما» (iq) یا «ریاضی» (math) باشد." };
  }
  const text = cleanText(src.text, MAX_TEXT_LEN);
  if (!text || text.length < 3) {
    return { ok: false, status: 400, error: "متن سؤال نمی‌تواند خالی باشد." };
  }
  if (!Array.isArray(src.options) || src.options.length !== 4) {
    return { ok: false, status: 400, error: "سؤال باید دقیقاً ۴ گزینه داشته باشد." };
  }
  const options = src.options.map((o) => cleanText(o, MAX_OPTION_LEN));
  if (options.some((o) => !o)) {
    return { ok: false, status: 400, error: "هیچ‌کدام از ۴ گزینه نباید خالی باشد." };
  }
  const uniq = new Set(options.map((o) => o.toLowerCase()));
  if (uniq.size !== options.length) {
    return { ok: false, status: 400, error: "گزینه‌های سؤال نباید تکراری باشند." };
  }
  const correct = Number(src.correct);
  if (!Number.isInteger(correct) || correct < 0 || correct > 3) {
    return { ok: false, status: 400, error: "گزینهٔ پاسخ درست باید یکی از گزینه‌های ۱ تا ۴ باشد." };
  }
  const explanation = cleanText(src.explanation, MAX_EXPLANATION_LEN);
  return {
    ok: true,
    value: {
      category,
      text,
      options,
      correct,
      explanation,
      // Used only for duplicate-text detection.
      _selfId: selfId,
    },
  };
}

function createQuizQuestionStore({ filePath, defaultBank, logError } = {}) {
  const builtin = Array.isArray(defaultBank) && defaultBank.length
    ? defaultBank
    : quizQuestions.QUIZ_BANK;
  let questions = builtin.map((q) => cloneQuestion(q));
  let source = "builtin";
  let lastError = "";

  function reportError(err) {
    lastError = String(err && err.message ? err.message : err);
    if (typeof logError === "function") {
      try { logError(err); } catch (_) {}
    }
  }

  function hasId(id) {
    return questions.some((q) => q.id === id);
  }

  function generateId(category) {
    let id = "";
    do {
      id = `custom_${category}_${crypto.randomBytes(4).toString("hex")}`;
    } while (hasId(id));
    return id;
  }

  function loadFromDisk() {
    if (!filePath) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && Array.isArray(parsed.questions) ? parsed.questions : null);
      if (!list) return;
      const cleaned = [];
      const seenIds = new Set();
      const seenTexts = new Set();
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const category = normalizeCategory(item.category);
        const text = cleanText(item.text, MAX_TEXT_LEN);
        const options = Array.isArray(item.options)
          ? item.options.map((o) => cleanText(o, MAX_OPTION_LEN))
          : [];
        const correct = Number(item.correct);
        if (!category || !text) continue;
        if (options.length !== 4 || options.some((o) => !o)) continue;
        if (new Set(options.map((o) => o.toLowerCase())).size !== 4) continue;
        if (!Number.isInteger(correct) || correct < 0 || correct > 3) continue;
        const textKey = text.toLowerCase();
        if (seenTexts.has(textKey)) continue;
        let id = String(item.id || "").trim().slice(0, 80);
        if (!id || seenIds.has(id)) {
          do {
            id = `custom_${category}_${crypto.randomBytes(4).toString("hex")}`;
          } while (seenIds.has(id));
        }
        seenIds.add(id);
        seenTexts.add(textKey);
        cleaned.push({
          id,
          category,
          text,
          options,
          correct,
          explanation: cleanText(item.explanation, MAX_EXPLANATION_LEN),
        });
        if (cleaned.length >= MAX_QUESTIONS) break;
      }
      if (cleaned.length) {
        questions = cleaned;
        source = "file";
      }
    } catch (err) {
      // Corrupt or unreadable file: keep serving the built-in bank.
      reportError(err);
    }
  }

  function persist() {
    if (!filePath) {
      return { ok: false, error: "مسیر ذخیره‌سازی بانک سؤال تنظیم نشده است." };
    }
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = { version: 1, updatedAt: Date.now(), questions };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, filePath);
      source = "file";
      lastError = "";
      return { ok: true };
    } catch (err) {
      reportError(err);
      try { fs.unlinkSync(tmp); } catch (_) {}
      return { ok: false, error: "ذخیره‌سازی بانک سؤال روی دیسک ناموفق بود." };
    }
  }

  function isDuplicateText(text, selfId) {
    const key = text.toLowerCase();
    return questions.some((q) => q.id !== selfId && q.text.toLowerCase() === key);
  }

  // Same contract as quiz_questions.getQuizQuestions(category).
  function getQuizQuestions(category = "all") {
    const cat = quizQuestions.normalizeQuizCategory(category);
    const list = cat === "all" ? questions : questions.filter((q) => q.category === cat);
    return list.map((q) => cloneQuestion(q));
  }

  function listAll() {
    const out = questions.map((q) => cloneQuestion(q));
    return {
      questions: out,
      total: out.length,
      counts: {
        all: out.length,
        iq: out.filter((q) => q.category === "iq").length,
        math: out.filter((q) => q.category === "math").length,
      },
      source,
      builtinCount: builtin.length,
      maxQuestions: MAX_QUESTIONS,
    };
  }

  function getById(id) {
    const q = questions.find((x) => x.id === String(id || ""));
    return q ? cloneQuestion(q) : null;
  }

  function count() {
    return questions.length;
  }

  function create(input) {
    const v = validateQuestionInput(input);
    if (!v.ok) return v;
    if (questions.length >= MAX_QUESTIONS) {
      return { ok: false, status: 409, error: `حداکثر ${MAX_QUESTIONS} سؤال در بانک مجاز است.` };
    }
    if (isDuplicateText(v.value.text, "")) {
      return { ok: false, status: 409, error: "سؤالی با همین متن از قبل در بانک وجود دارد." };
    }
    const question = {
      id: generateId(v.value.category),
      category: v.value.category,
      text: v.value.text,
      options: v.value.options,
      correct: v.value.correct,
      explanation: v.value.explanation,
    };
    questions.push(question);
    const saved = persist();
    if (!saved.ok) {
      questions.pop();
      return { ok: false, status: 500, error: saved.error };
    }
    return { ok: true, question: cloneQuestion(question) };
  }

  function update(id, input) {
    const idx = questions.findIndex((x) => x.id === String(id || ""));
    if (idx === -1) return { ok: false, status: 404, error: "سؤال موردنظر پیدا نشد." };
    const prev = questions[idx];
    const v = validateQuestionInput(input, { selfId: prev.id });
    if (!v.ok) return v;
    if (isDuplicateText(v.value.text, prev.id)) {
      return { ok: false, status: 409, error: "سؤال دیگری با همین متن در بانک وجود دارد." };
    }
    const next = {
      id: prev.id,
      category: v.value.category,
      text: v.value.text,
      options: v.value.options,
      correct: v.value.correct,
      explanation: v.value.explanation,
    };
    questions[idx] = next;
    const saved = persist();
    if (!saved.ok) {
      questions[idx] = prev;
      return { ok: false, status: 500, error: saved.error };
    }
    return { ok: true, question: cloneQuestion(next) };
  }

  function remove(id) {
    const idx = questions.findIndex((x) => x.id === String(id || ""));
    if (idx === -1) return { ok: false, status: 404, error: "سؤال موردنظر پیدا نشد." };
    if (questions.length <= 1) {
      return { ok: false, status: 409, error: "حداقل یک سؤال باید در بانک باقی بماند." };
    }
    const [removed] = questions.splice(idx, 1);
    const saved = persist();
    if (!saved.ok) {
      questions.splice(idx, 0, removed);
      return { ok: false, status: 500, error: saved.error };
    }
    return { ok: true, removed: removed.id };
  }

  function stats() {
    return { source, total: questions.length, builtinCount: builtin.length, lastError };
  }

  loadFromDisk();

  return {
    getQuizQuestions,
    listAll,
    getById,
    count,
    create,
    update,
    remove,
    stats,
  };
}

module.exports = {
  createQuizQuestionStore,
  validateQuestionInput,
  EDITABLE_CATEGORIES,
  MAX_QUESTIONS,
};
