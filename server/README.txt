اصلاحات انجام‌شده در بسته کامل سرور و پنل مدیریت:
- یکسان‌سازی نام فایل‌ها با requireهای پروژه (server.js, admin.html, admin_auth.json, admin_guard.cjs, admin_routes.cjs, db.js)
- اصلاح باگ resetPointsTo در admin_routes.cjs (حفظ مقدار 0 به‌جای تبدیل ناخواسته به 1000)
- محدودسازی طول شناسه روم در ساخت روم از پنل مدیریت
- افزودن اخراج و میوت مدت‌دارِ کاملاً ایزوله برای هر روم (/api/admin/rooms/kick, /api/admin/rooms/mute, /api/admin/rooms/unmute)
- افزودن انتخاب مدت اخراج و دقیقه دلخواه میوت در پنل مدیریت (admin.html)
