require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { initializeApp, cert, getApps, applicationDefault } = require("firebase-admin/app");
const fs = require("fs");
const path = require("path");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const isProduction = process.env.NODE_ENV === "production";
if (isProduction && !String(process.env.ALLOWED_ORIGINS || "").trim()) {
  console.error("Missing required environment variable: ALLOWED_ORIGINS");
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const allowedOrigins = String(process.env.ALLOWED_ORIGINS || "http://127.0.0.1:5500,http://localhost:5500,http://localhost:3000")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "100kb" }));
app.use((req, res, next) => {
  req.requestId = String(req.headers["x-request-id"] || require("crypto").randomUUID());
  res.set("X-Request-Id", req.requestId);
  const startedAt = Date.now();
  res.on("finish", () => {
    console.log(JSON.stringify({
      level: "info",
      type: "http_request",
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt
    }));
  });
  next();
});
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false
}));

let adminAuth = null;
let adminDb = null;
let firebaseInitError = null;

function loadLocalServiceAccount() {
  const configuredPath = String(process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "").trim();
  const candidates = [
    configuredPath && path.resolve(__dirname, configuredPath),
    path.join(__dirname, "serviceAccountKey.json")
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const serviceAccount = JSON.parse(fs.readFileSync(candidate, "utf8"));
    return { serviceAccount, source: candidate };
  }
  return null;
}

function initFirebaseAdmin() {
  if (getApps().length) {
    adminAuth = getAuth();
    adminDb = getFirestore();
    return true;
  }

  try {
    if (String(process.env.FIREBASE_SERVICE_ACCOUNT || "").trim()) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      initializeApp({ credential: cert(serviceAccount) });
      console.log("Firebase Admin initialized from FIREBASE_SERVICE_ACCOUNT");
    } else {
      const local = loadLocalServiceAccount();
      if (local) {
        initializeApp({ credential: cert(local.serviceAccount) });
        console.log(`Firebase Admin initialized from ${local.source}`);
      } else if (isProduction) {
        initializeApp({ credential: applicationDefault() });
        console.log("Firebase Admin initialized with application default credentials");
      } else {
        firebaseInitError = new Error(
          "Firebase credentials not found. Download serviceAccountKey.json from Firebase Console and place it in the backend folder."
        );
        console.warn(firebaseInitError.message);
        return false;
      }
    }

    adminAuth = getAuth();
    adminDb = getFirestore();
    firebaseInitError = null;
    return true;
  } catch (error) {
    firebaseInitError = error;
    console.error("Firebase Admin initialization failed:", error.message);
    return false;
  }
}

initFirebaseAdmin();

function requireFirebase(req, res, next) {
  if (adminAuth && adminDb) return next();
  return res.status(503).json({
    success: false,
    message: "Firebase backend is not configured. Add backend/serviceAccountKey.json and restart the server."
  });
}

async function requireAuth(req, res, next) {
  if (!adminAuth || !adminDb) return requireFirebase(req, res, next);
  try {
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    const token = header.slice(7).trim();
    req.authUser = await adminAuth.verifyIdToken(token, true);
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, message: "Invalid or expired login" });
  }
}

async function getProfile(uid) {
  const snap = await adminDb.collection("users").doc(uid).get();
  return snap.exists ? snap.data() || {} : null;
}


async function writeAdminAudit(req, action, targetUid, metadata = {}) {
  try {
    const ownerUid = req.authProfile?.ownerUid || req.authUser?.uid || null;
    await adminDb.collection("adminAuditLogs").add({
      action,
      actorUid: req.authUser?.uid || null,
      ownerUid,
      targetUid: targetUid || null,
      requestId: req.requestId || null,
      metadata,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.error("admin-audit-write failed", error);
  }
}

async function requireAdmin(req, res, next) {
  try {
    const profile = await getProfile(req.authUser.uid);
    if (!profile || profile.isDeleted === true || profile.isActive === false) {
      return res.status(403).json({ success: false, message: "Account is disabled" });
    }
    if (profile.role === "Staff") {
      return res.status(403).json({ success: false, message: "Admin permission required" });
    }
    req.authProfile = profile;
    return next();
  } catch (error) {
    return res.status(500).json({ success: false, message: "Permission check failed" });
  }
}

app.get("/", (req, res) => {
  res.json({ success: true, message: "StockFlow backend running" });
});

app.get("/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    success: true,
    status: "ok",
    firebaseConfigured: Boolean(adminAuth && adminDb),
    environment: process.env.NODE_ENV || "development",
    timestamp: new Date().toISOString()
  });
});

app.get("/ready", async (req, res) => {
  if (!adminDb) {
    return res.status(503).json({
      success: false,
      status: "not-ready",
      message: firebaseInitError?.message || "Firebase is not configured"
    });
  }
  try {
    await adminDb.collection("_health").limit(1).get();
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, status: "ready", timestamp: new Date().toISOString() });
  } catch (error) {
    console.error("Readiness check failed", error);
    return res.status(503).json({ success: false, status: "not-ready" });
  }
});


app.post("/api/staff", requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const phone = String(req.body?.phone || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");

    if (!name || !phone || !email || !password) {
      return res.status(400).json({ success: false, message: "All staff fields are required" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Enter a valid email" });
    }
    if (!/^(?=.*[A-Z])(?=.*[0-9])(?=.*[\W_]).{8,}$/.test(password)) {
      return res.status(400).json({ success: false, message: "Password does not meet security requirements" });
    }

    const ownerUid = req.authProfile.ownerUid || req.authUser.uid;
    const userRecord = await adminAuth.createUser({ email, password, displayName: name, disabled: false });

    try {
      await adminDb.collection("users").doc(userRecord.uid).set({
        name, phone, email, role: "Staff", ownerUid, adminUid: ownerUid,
        createdBy: req.authUser.uid, isActive: true, isDeleted: false,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      });
    } catch (error) {
      await adminAuth.deleteUser(userRecord.uid).catch(() => {});
      throw error;
    }

    await writeAdminAudit(req, "staff.create", userRecord.uid, { email });
    return res.status(201).json({ success: true, uid: userRecord.uid, message: "Staff account created" });
  } catch (error) {
    console.error("create-staff failed", error);
    if (error?.code === "auth/email-already-exists") {
      return res.status(409).json({ success: false, message: "Email is already registered" });
    }
    return res.status(500).json({ success: false, message: "Unable to create staff account" });
  }
});

app.patch("/api/staff/:uid/status", requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUid = String(req.params.uid || "").trim();
    const isActive = req.body?.isActive === true;
    const targetProfile = await getProfile(targetUid);
    const ownerUid = req.authProfile.ownerUid || req.authUser.uid;
    if (!targetProfile || targetProfile.role !== "Staff" || targetProfile.ownerUid !== ownerUid) {
      return res.status(404).json({ success: false, message: "Staff user not found" });
    }
    await Promise.all([
      adminAuth.updateUser(targetUid, { disabled: !isActive }),
      adminDb.collection("users").doc(targetUid).update({ isActive, updatedAt: new Date().toISOString(), updatedBy: req.authUser.uid })
    ]);
    await writeAdminAudit(req, isActive ? "staff.enable" : "staff.disable", targetUid);
    return res.json({ success: true, message: isActive ? "Staff enabled" : "Staff disabled" });
  } catch (error) {
    console.error("staff-status failed", error);
    return res.status(500).json({ success: false, message: "Unable to update staff status" });
  }
});

app.delete("/api/firebase/delete-user/:uid", requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUid = String(req.params.uid || "").trim();
    if (!targetUid || targetUid === req.authUser.uid) {
      return res.status(400).json({ success: false, message: "Invalid target user" });
    }

    const targetProfile = await getProfile(targetUid);
    if (!targetProfile) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const ownerUid = req.authProfile.ownerUid || req.authUser.uid;
    if (targetProfile.role !== "Staff" || targetProfile.ownerUid !== ownerUid) {
      return res.status(403).json({ success: false, message: "You cannot delete this user" });
    }

    await adminAuth.deleteUser(targetUid);
    await adminDb.collection("users").doc(targetUid).delete();
    await writeAdminAudit(req, "staff.delete", targetUid, { email: targetProfile.email || null });

    res.json({ success: true, message: "Staff user deleted" });
  } catch (error) {
    console.error("delete-user failed", error);
    res.status(500).json({ success: false, message: "Unable to delete user" });
  }
});

// Password recovery must use Firebase's signed email reset link from the client.

function encodeCursor(docSnap) {
  return Buffer.from(JSON.stringify({ id: docSnap.id })).toString("base64url");
}
function decodeCursor(value) {
  if (!value) return null;
  try { return JSON.parse(Buffer.from(String(value), "base64url").toString("utf8")); } catch { return null; }
}

async function listOwnedCollection(req, res, collectionName) {
  try {
    const profile = await getProfile(req.authUser.uid);
    if (!profile || profile.isDeleted === true || profile.isActive === false) return res.status(403).json({success:false,message:"Account is disabled"});
    const ownerUid = profile.ownerUid || req.authUser.uid;
    const pageSize = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    let q = adminDb.collection(collectionName).where("ownerUid", "==", ownerUid).orderBy("__name__").limit(pageSize + 1);
    const cursor = decodeCursor(req.query.cursor);
    if (cursor?.id) { const snap = await adminDb.collection(collectionName).doc(cursor.id).get(); if (snap.exists) q = q.startAfter(snap); }
    const result = await q.get();
    const docs = result.docs.slice(0, pageSize);
    return res.json({success:true,items:docs.map(d=>({id:d.id,...d.data()})),nextCursor:result.docs.length>pageSize?encodeCursor(docs[docs.length-1]):null});
  } catch (error) {
    console.error(`list-${collectionName} failed`, error);
    return res.status(500).json({success:false,message:"Unable to load records"});
  }
}


app.get("/api/system/status", requireAuth, requireAdmin, async (req, res) => {
  try {
    const ownerUid = req.authProfile.ownerUid || req.authUser.uid;
    const [products, orders, users, recentAudit] = await Promise.all([
      adminDb.collection("products").where("ownerUid", "==", ownerUid).count().get(),
      adminDb.collection("orders").where("ownerUid", "==", ownerUid).count().get(),
      adminDb.collection("users").where("ownerUid", "==", ownerUid).count().get(),
      adminDb.collection("adminAuditLogs").where("ownerUid", "==", ownerUid).orderBy("createdAt", "desc").limit(10).get()
    ]);
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      status: "operational",
      counts: {
        products: products.data().count,
        orders: orders.data().count,
        staffProfiles: users.data().count
      },
      recentAdminActions: recentAudit.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error("system-status failed", error);
    return res.status(500).json({ success: false, message: "Unable to load system status" });
  }
});

app.get("/api/products", requireAuth, (req,res)=>listOwnedCollection(req,res,"products"));
app.get("/api/orders", requireAuth, (req,res)=>listOwnedCollection(req,res,"orders"));

app.all("/api/auth/reset-password", (req, res) => {
  res.status(410).json({
    success: false,
    message: "Direct password reset is disabled. Use the secure email reset link."
  });
});

// Public (pre-registration) lookup: does a user with this phone already
// exist? Uses the Admin SDK (bypasses Firestore rules) because this check
// must run BEFORE the caller has an account, so they have no auth token yet.
app.post("/api/auth/check-phone", requireFirebase, async (req, res) => {
  try {
    const phone = String(req.body?.phone || "").trim();
    if (!phone) return res.status(400).json({ success: false, message: "Phone number is required" });

    const snap = await adminDb.collection("users").where("phone", "==", phone).limit(5).get();
    const exists = snap.docs.some((doc) => doc.data()?.isDeleted !== true);
    return res.json({ success: true, exists });
  } catch (error) {
    console.error("check-phone failed", error);
    return res.status(500).json({ success: false, message: "Unable to check phone number right now" });
  }
});

// Public (pre-login) lookup: phone -> registered email, for the
// "Find email/username" screen on the login page. No auth required by
// definition (a user recovering their forgotten email can't be logged in
// yet) — uses the Admin SDK so it works regardless of Firestore rules.
app.post("/api/auth/find-email", requireFirebase, async (req, res) => {
  try {
    const phone = String(req.body?.phone || "").trim();
    if (!phone) return res.status(400).json({ success: false, message: "Phone number is required" });

    // Single-field filter only (matches how this app queries phone
    // elsewhere) so it works without needing a new Firestore composite index.
    const snap = await adminDb.collection("users")
      .where("phone", "==", phone)
      .limit(5)
      .get();

    const match = snap.docs.find((doc) => doc.data()?.isDeleted !== true);
    if (!match) {
      return res.json({ success: false, message: "No account found with this phone number" });
    }
    const email = match.data()?.email;
    if (!email) {
      return res.json({ success: false, message: "No account found with this phone number" });
    }
    return res.json({ success: true, email });
  } catch (error) {
    console.error("find-email failed", error);
    return res.status(500).json({ success: false, message: "Unable to search right now" });
  }
});

app.use((error, req, res, next) => {
  if (error && error.message === "Origin not allowed by CORS") {
    return res.status(403).json({ success: false, message: "Origin not allowed" });
  }
  console.error("Unhandled error", error);
  return res.status(500).json({ success: false, message: "Internal server error" });
});

module.exports = app;
