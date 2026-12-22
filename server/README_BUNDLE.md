# Advin Hokm — Bundle (PvP + AI rooms on one server)

این بسته همهٔ فایل‌های لازم (سرور اصلی + صفحات لابی و بازی ۲ نفره و ۴ نفره + ادوین کوییز + پنل مدیریت) را یکجا دارد.

## فایل‌ها
- `server.js`: سرور اصلی (HTTP + WebSocket + PvP و AI rooms + حکم ۴ نفره، حکم ۲ نفره و ادوین کوییز)
- `db.js`: اتصال اختیاری PostgreSQL (admin sessions، host_moderation)
- `admin_guard.cjs` / `admin_routes.cjs` / `admin.html` / `admin_auth.json`: پنل مدیریت اصلی (ورود نام کاربری + رمز + کد تایید چرخشی ۲FA سازگار با Aegis)
- `quiz_question_store.js`: بانک سؤال کوییز با ذخیره‌سازی در `DATA_DIR/quiz_questions.json` (پیش‌فرض: بانک داخلی)
- `quiz_admin_routes.cjs` / `quiz_admin.html` / `quiz_admin_auth.json`: پنل مستقل و جدای مدیریت بانک سؤال کوییز (کاربر `q_admin` + رمز + کد تایید چرخشی ۲FA، مسیر و API جدا از پنل مدیریت اصلی)
- `json_store.js`: ذخیره‌سازی JSON با نوشتن دسته‌ای و غیرمسدودکننده
- `perf_diag.js`: مانیتور لگ حلقه رویداد و لاگ‌های `[PERF]` (فایل `DATA_DIR/perf_diag.log`)
- `game_catalog.js`: کاتالوگ روم‌های حکم ۴ نفره / ۲ نفره / ادوین کوییز و تشخیص gameMode
- `public/index.html`: صفحهٔ اصلی (انتخاب بازی، لیست روم‌ها، ورود)
- `public/host.html` / `public/hokm.html`: لابی و بازی ۴ نفره PvP (اسکریپت مشترک `hokm-client.js` + `hokm-core.js`)
- `public/host_ai.html` / `public/hokm_ai.html`: لابی و بازی ۴ نفره AI (همان اسکریپت مشترک با پرچم `__ADVIN_AI_HOKM__`)
- `public/host2.html` / `public/hokm2.html` / `public/hokm2-core.js`: لابی و بازی حکم ۲ نفره
- `quiz_engine.js` / `quiz_questions.js`: موتور بازی و بانک سؤال ادوین کوییز (۳۰ سؤال فارسی: ۱۵ هوش + ۱۵ ریاضی) — gameMode سوم `quiz`
- `public/host_quiz.html` / `public/quiz/quiz.html` / `public/quiz/quiz.js` / `public/quiz/quiz.css`: لابی میز و صفحهٔ بازی ادوین کوییز (۲/۴/۶/۸ نفره، PvP و AI)
- `public/login.html` / `public/ladder.html`: ورود و جدول امتیازات (لدر جدا برای حکم ۴ نفره / حکم ۲ نفره / ادوین کوییز)
- `public/hokm-diag.js`: ابزار تشخیص موقت لگ سمت کلاینت (`window.HokmDiag`)
- `host_moderation.sql`, `ERROR_LOG_README.txt`, `DEPLOY_HOST_MODERATION.md`, `package.json`, `railway.json`
