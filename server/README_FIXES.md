# اصلاحات ماژول‌های دیتابیس و احراز هویت ادمین

## db_3.js
- `saveAdminSession` اکنون `updated_at` یا `created_at` را به‌صورت تمیز حفظ می‌کند و `getAdminSession` نشست‌های منقضی را پاک‌سازی می‌کند.

## admin_auth_3.json
- ساختار JSON معتبر و یکپارچه (بدون تغییر در `adminPath` یا `passwordHash`).

## admin_guard_3.cjs
- بررسی دقیق‌تر `verifyScryptPassword` (کنترل طول هگز و `timingSafeEqual`).
- پشتیبانی از نشست‌های Postgres با fallback امن به حافظه.

## admin_routes_3.cjs
- اصلاح `actorUsername` در `adminResetGameLadder` تا به‌جای مقدار ثابت `"admin"`، از `session.username` واقعی استفاده کند.
- حفظ کامل سایر مسیرهای ریست لدر، روم‌ها، کشورها و مودریشن.
