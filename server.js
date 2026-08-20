// Local development entry point only. Vercel deployment uses api/index.js
// instead (Vercel runs the Express app as a serverless function and never
// calls app.listen() itself).
require("dotenv").config();
const app = require("./app");

const PORT = Number(process.env.PORT) || 5000;
const server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

function shutdown(signal) {
  console.log(`${signal} received; closing HTTP server`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
