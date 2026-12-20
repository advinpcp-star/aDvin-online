# راهنمای استقرار کامل سیستم مدیریت اختصاصی هاست (v30)

1. همه فایل‌های داخل `advin_host_lobby_v30.zip` را در ریشه پروژه جایگزین کنید:
   - `server.js`
   - `db.js`
   - `host_moderation_store.js`
   - `host.html`
   - `index.html`
   - `hokm.html`
   - `host_moderation.sql`
2. در صورت استفاده از PostgreSQL (`DATABASE_URL`)، جدول `host_moderation` هنگام استارت با `initDb()` ساخته می‌شود؛ اگر نیاز به اجرای دستی بود `host_moderation.sql` را اجرا کنید.
3. سرویس را ری‌استارت کنید و صفحات را با `Ctrl+F5` رفرش کنید.
