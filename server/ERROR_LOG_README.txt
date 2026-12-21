مسیر فایل لاگ یکپارچه خطاها:
DATA_DIR/app_errors.log (هر خط یک JSON شامل ts, source, message, stack, extra)
هم خطاهای سرور (uncaughtException, unhandledRejection, WS errors)
و هم خطاهای کلاینت (host.html, host_ai.html, index.html, hokm.html via /api/client-error)
در این فایل ثبت می‌شوند.
