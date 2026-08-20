// Vercel serverless entry point. Vercel treats the exported Express app as
// a request handler and invokes it per-request — no app.listen() here.
const app = require("../app");

module.exports = app;
