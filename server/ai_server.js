// Standalone AI entry (npm run start:ai).
// AI rooms plus the host_ai.html / hokm_ai.html pages and their auth/protocol
// live in the main server, so this entry delegates to it on the AI port.
process.env.PORT = String(process.env.AI_PORT || process.env.PORT || 4010);
require("./server.js");
