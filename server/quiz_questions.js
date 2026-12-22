// Advin Quiz question bank (Persian). Server-side only: correct answers never
// reach the client before the reveal phase.
// Categories: "iq" (هوش و معما) and "math" (ریاضی). "all" = both.

const QUIZ_BANK = [
  // ---------------- IQ ----------------
  {
    id: "iq_forest_tree",
    category: "iq",
    text: "جنگل به درخت مانند درخت به ... است؟",
    options: ["گیاه", "برگ", "شاخه", "حرا"],
    correct: 1,
    explanation: "همان‌طور که جنگل از چندین درخت تشکیل شده، یک درخت هم برگ‌های زیادی دارد. «شاخه» گزینهٔ نزدیک است اما درست نیست، چون همهٔ درخت‌ها شاخه ندارند.",
  },
  {
    id: "iq_two_apples",
    category: "iq",
    text: "از ۳ سیب، ۲ سیب بردار. الان چند سیب داری؟",
    options: ["۱", "۲", "۳", "۰"],
    correct: 1,
    explanation: "همان ۲ سیبی را که برداشتی داری!",
  },
  {
    id: "iq_number_series",
    category: "iq",
    text: "در این دنباله یک عدد با الگوی بقیه هم‌خوانی ندارد. کدام عدد است؟  ۳، ۵، ۷، ۱۱، ۱۴، ۱۷",
    options: ["۵", "۷", "۱۴", "۱۷"],
    correct: 2,
    explanation: "بقیهٔ عددها اول هستند؛ ۱۴ عددی مرکب است (۲ × ۷).",
  },
  {
    id: "iq_sheep",
    category: "iq",
    text: "یک کشاورز ۱۷ گوسفند داشت. همه به‌جز ۹ تای آن‌ها مردند. چند گوسفند زنده ماند؟",
    options: ["۸", "۹", "۱۷", "۰"],
    correct: 1,
    explanation: "«همه به‌جز ۹ تا» یعنی دقیقاً همان ۹ گوسفند زنده مانده‌اند.",
  },
  {
    id: "iq_day_after_tomorrow",
    category: "iq",
    text: "روز بعد از پس‌فردا، چهار روز قبل از دوشنبه است. امروز چه روزی است؟",
    options: ["دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه"],
    correct: 0,
    explanation: "چهار روز قبل از دوشنبه، پنجشنبه است؛ اگر امروز دوشنبه باشد، پس‌فردا چهارشنبه و روز بعد از آن پنجشنبه می‌شود.",
  },
  {
    id: "iq_book_fork",
    category: "iq",
    text: "کتاب به خواندن مانند چنگال به ... است؟",
    options: ["نقاشی", "نوشتن", "هم‌زدن", "خوردن"],
    correct: 3,
    explanation: "همان‌طور که با کتاب می‌خوانیم، با چنگال غذا می‌خوریم.",
  },
  {
    id: "iq_bob_apples",
    category: "iq",
    text: "اگر باب در یک هفتهٔ کاری ۱۵ سیب فروخته باشد، به‌طور میانگین روزی چند سیب فروخته است؟",
    options: ["۱", "۳", "۶", "۱۵"],
    correct: 1,
    explanation: "هفتهٔ کاری ۵ روز است؛ ۱۵ تقسیم بر ۵ مساوی ۳ می‌شود.",
  },
  {
    id: "iq_pig_pork",
    category: "iq",
    text: "«خوک به گوشت خوک» مانند «گاو به ...» است؟",
    options: ["بره", "گوشت گاو", "خورش", "گله"],
    correct: 1,
    explanation: "گوشت خوک را pork و گوشت گاو را beef می‌گویند.",
  },
  {
    id: "iq_boat_plane",
    category: "iq",
    text: "«قایق به آب» مانند «هواپیما به ...» است؟",
    options: ["پرواز", "آسمان", "شناور بودن", "هوا"],
    correct: 3,
    explanation: "قایق در آب حرکت می‌کند و هواپیما در هوا پرواز می‌کند.",
  },
  {
    id: "iq_insect",
    category: "iq",
    text: "کدام‌یک از این کلمات «حشره» است؟",
    options: ["کوالا", "گوریل", "مورچه", "خرس"],
    correct: 2,
    explanation: "مورچه حشره است؛ بقیهٔ گزینه‌ها پستاندارند.",
  },
  {
    id: "iq_bracelets_gold",
    category: "iq",
    text: "برخی دستبندها جواهر باارزش هستند. همهٔ دستبندها از طلا ساخته شده‌اند. کدام گزینه قطعاً درست است؟",
    options: [
      "برخی دستبندها از نقره ساخته شده‌اند",
      "برخی جواهرات از طلا ساخته شده‌اند",
      "همهٔ جواهرات دستبند هستند",
      "هیچ دستبندی جواهر نیست",
    ],
    correct: 1,
    explanation: "چون بعضی دستبندها جواهرند و همهٔ دستبندها طلا هستند، پس برخی جواهرات قطعاً از طلا ساخته شده‌اند.",
  },
  {
    id: "iq_not_number",
    category: "iq",
    text: "کدام گزینه عدد نیست؟",
    options: ["۹", "۱۹", "نوزده", "۹۰"],
    correct: 2,
    explanation: "«نوزده» با حروف نوشته شده است، نه با رقم.",
  },
  {
    id: "iq_machines",
    category: "iq",
    text: "اگر ۵ ماشین در ۵ دقیقه ۵ قطعه بسازند، ۱۰ ماشین در ۱۰ دقیقه چند قطعه می‌سازند؟",
    options: ["۱۰", "۲۰", "۲۵", "۵۰"],
    correct: 1,
    explanation: "هر ماشین در ۵ دقیقه یک قطعه می‌سازد؛ پس ۱۰ ماشین در ۱۰ دقیقه ۲۰ قطعه می‌سازند.",
  },
  {
    id: "iq_race_last",
    category: "iq",
    text: "در یک مسابقهٔ دو، اگر از نفر آخر جلو بزنی، الان چندم هستی؟",
    options: ["اول", "دوم", "ماقبل آخر", "آخر"],
    correct: 2,
    explanation: "با جلو زدن از نفر آخر، جای او را می‌گیری؛ پس ماقبل آخر می‌شوی.",
  },
  {
    id: "iq_snail_well",
    category: "iq",
    text: "یک حلزون هر روز ۳ متر بالا می‌رود و هر شب ۲ متر پایین می‌آید. برای رسیدن به بالای چاه ۱۰ متری چند روز لازم دارد؟",
    options: ["۵", "۸", "۱۰", "۱۲"],
    correct: 1,
    explanation: "پس از ۷ روز و شب، ۷ متر بالا رفته است؛ روز هشتم ۳ متر بالا می‌رود و به ۱۰ متر می‌رسد.",
  },

  // ---------------- Math ----------------
  {
    id: "math_4_plus_4_minus_3",
    category: "math",
    text: "حاصل ۴ + ۴ − ۳ چند است؟",
    options: ["۴", "۵", "۶", "۷"],
    correct: 1,
    explanation: "۴ + ۴ = ۸ و ۸ − ۳ = ۵.",
  },
  {
    id: "math_45_minus_9_plus_33",
    category: "math",
    text: "حاصل (۴۵ − ۹) + ۳۳ چند است؟",
    options: ["۵۸", "۶۸", "۶۹", "۷۰"],
    correct: 2,
    explanation: "۴۵ − ۹ = ۳۶ و ۳۶ + ۳۳ = ۶۹.",
  },
  {
    id: "math_9_times_3_true",
    category: "math",
    text: "حاصل ۹ × ۳ چند است؟",
    options: ["۲۷", "۲۴", "۳۶", "۳۰"],
    correct: 0,
    explanation: "۹ × ۳ مساوی ۲۷ است.",
  },
  {
    id: "math_7_times_8",
    category: "math",
    text: "حاصل ۷ × ۸ چند است؟",
    options: ["۴۸", "۵۴", "۵۶", "۶۴"],
    correct: 2,
    explanation: "۷ × ۸ = ۵۶.",
  },
  {
    id: "math_12_times_12",
    category: "math",
    text: "حاصل ۱۲ × ۱۲ چند است؟",
    options: ["۱۲۴", "۱۳۴", "۱۴۴", "۱۵۴"],
    correct: 2,
    explanation: "۱۲ × ۱۲ = ۱۴۴.",
  },
  {
    id: "math_percent_30_of_200",
    category: "math",
    text: "۳۰ درصد از ۲۰۰ چند می‌شود؟",
    options: ["۳۰", "۶۰", "۷۰", "۹۰"],
    correct: 1,
    explanation: "۲۰۰ × ۳۰ ÷ ۱۰۰ = ۶۰.",
  },
  {
    id: "math_half_48_plus_12",
    category: "math",
    text: "نصفِ ۴۸ به‌علاوهٔ ۱۲ چند است؟",
    options: ["۲۴", "۳۶", "۴۲", "۴۸"],
    correct: 1,
    explanation: "نصف ۴۸ می‌شود ۲۴ و ۲۴ + ۱۲ = ۳۶.",
  },
  {
    id: "math_prime_number",
    category: "math",
    text: "کدام عدد اول است؟",
    options: ["۹", "۱۵", "۲۱", "۲۹"],
    correct: 3,
    explanation: "۲۹ فقط بر ۱ و خودش بخش‌پذیر است؛ بقیه دست‌کم بر ۳ یا ۵ یا ۷ بخش می‌شوند.",
  },
  {
    id: "math_100_minus_37",
    category: "math",
    text: "حاصل ۱۰۰ − ۳۷ چند است؟",
    options: ["۶۳", "۶۷", "۷۳", "۷۷"],
    correct: 0,
    explanation: "۱۰۰ − ۳۷ = ۶۳.",
  },
  {
    id: "math_book_pages",
    category: "math",
    text: "اگر کتابی ۳۵۰ صفحه باشد و روزی ۵۰ صفحه بخوانی، چند روز طول می‌کشد؟",
    options: ["۵", "۶", "۷", "۸"],
    correct: 2,
    explanation: "۳۵۰ ÷ ۵۰ = ۷ روز.",
  },
  {
    id: "math_2_power_5",
    category: "math",
    text: "حاصل ۲ به توان ۵ (۲×۲×۲×۲×۲) چند است؟",
    options: ["۱۰", "۱۶", "۲۵", "۳۲"],
    correct: 3,
    explanation: "۲ × ۲ × ۲ × ۲ × ۲ = ۳۲.",
  },
  {
    id: "math_smallest_decimal",
    category: "math",
    text: "کوچک‌ترین عدد بین این گزینه‌ها کدام است؟",
    options: ["۰٫۵", "۰٫۰۵", "۰٫۱۵", "۰٫۴"],
    correct: 1,
    explanation: "۰٫۰۵ از همه کوچک‌تر است.",
  },
  {
    id: "math_6_times_7_plus_3",
    category: "math",
    text: "حاصل ۶ × (۷ + ۳) چند است؟",
    options: ["۴۵", "۵۵", "۶۰", "۷۲"],
    correct: 2,
    explanation: "۷ + ۳ = ۱۰ و ۶ × ۱۰ = ۶۰.",
  },
  {
    id: "math_train_speed",
    category: "math",
    text: "قطاری ۱۲۰ کیلومتر را در ۲ ساعت طی می‌کند. سرعت متوسط آن چند کیلومتر بر ساعت است؟",
    options: ["۴۰", "۵۰", "۶۰", "۸۰"],
    correct: 2,
    explanation: "۱۲۰ ÷ ۲ = ۶۰ کیلومتر بر ساعت.",
  },
  {
    id: "math_percent_25_of_80",
    category: "math",
    text: "۲۵ درصد از ۸۰ چند است؟",
    options: ["۱۵", "۲۰", "۲۵", "۴۰"],
    correct: 1,
    explanation: "۸۰ × ۲۵ ÷ ۱۰۰ = ۲۰.",
  },
];

const QUIZ_CATEGORIES = ["all", "iq", "math"];

function normalizeQuizCategory(value) {
  const c = String(value || "").trim().toLowerCase();
  return QUIZ_CATEGORIES.includes(c) ? c : "all";
}

function getQuizQuestions(category = "all") {
  const cat = normalizeQuizCategory(category);
  if (cat === "all") return QUIZ_BANK.slice();
  return QUIZ_BANK.filter((q) => q.category === cat);
}

module.exports = {
  QUIZ_BANK,
  QUIZ_CATEGORIES,
  normalizeQuizCategory,
  getQuizQuestions,
};
