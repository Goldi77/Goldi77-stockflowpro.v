# Deploying the backend to Vercel (free, no sleep, no card)

The Express app now lives in `app.js` (no `app.listen()`), with two entry
points:
- `server.js` — for local development (`npm start`), still runs a normal
  Node HTTP server on `PORT` (default 5000).
- `api/index.js` — for Vercel, which runs the same Express app as a
  serverless function per-request instead.

## Steps

1. Push this `backend/` folder to a GitHub repo (or a subfolder of your
   main repo — either works).
2. Go to vercel.com → **Add New... → Project** → import that repo.
3. If `backend/` is a subfolder of a larger repo, set **Root Directory**
   to `backend` in the import screen.
4. Framework preset: **Other**. Leave Build Command empty (nothing to
   build — it's plain Node).
5. Before deploying, add these **Environment Variables** (same values you
   used on Render):
   - `FIREBASE_SERVICE_ACCOUNT` — the full service account JSON, as one
     line (this is the one you already have from Firebase Console →
     Project Settings → Service Accounts → Generate new private key).
   - `ALLOWED_ORIGINS` — your frontend origin(s), comma-separated, e.g.
     `https://stocksflow-pro.web.app`
   - `NODE_ENV` — `production`
6. Deploy. Vercel gives you a URL like
   `https://your-project.vercel.app` — that's your new `adminApiUrl`.
7. Update `frontend/runtime-config.js`:
   ```js
   adminApiUrl: "https://your-project.vercel.app",
   ```
   and redeploy the frontend (or just re-upload if using Firebase
   Hosting — `firebase deploy --only hosting`).
8. Test: `https://your-project.vercel.app/health` should return
   `{"success":true,"status":"ok",...}` — and should respond in well
   under a second, even after being idle (no Render-style 30–50s wait).

## Notes

- Vercel's free (Hobby) tier: no card required, each function run has a
  10-second execution limit by default (plenty for this app's requests)
  and 100GB bandwidth/month.
- If you ever add something long-running (large exports, webhooks that
  need retries, etc.), keep that in mind — serverless functions aren't
  meant to run for minutes at a time. Everything in this app's `app.js`
  today is quick request/response, so it's a good fit as-is.
- Local development is unaffected — `npm start` still runs `server.js`
  exactly like before.
