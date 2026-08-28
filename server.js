const http = require("http");
const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const serviceAccount = require("./serviceAccountKey.json");

const app = initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore(app);
const auth = getAuth(app);

const PORT = process.env.PORT || 4000;
const HOST = "127.0.0.1";
const ADMIN_SIGNIN_URL =
  (process.env.ADMIN_URL || "https://admin.ohmy.ink").replace(/\/$/, "") + "/signin";

// --- helpers -----------------------------------------------------------------

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

// Extract the trailing doc id from a Firestore DocumentReference (or string).
function refId(ref) {
  if (!ref) return null;
  if (typeof ref === "string") {
    const parts = ref.split("/");
    return parts[parts.length - 1] || null;
  }
  if (ref.id) return ref.id;
  if (ref._path && Array.isArray(ref._path.segments)) {
    const s = ref._path.segments;
    return s[s.length - 1] || null;
  }
  return null;
}

// Link users/{uid} (found by email) to machines/{machineId}. Mutates `log`.
async function linkUserToMachine(email, machineId, mode, log) {
  const userSnap = await db
    .collection("users")
    .where("email", "==", email)
    .limit(1)
    .get();

  if (userSnap.empty) {
    log.push(
      `No user document found for '${email}'. It is created on the person's first sign-in to the ohmyink-admin app.`
    );
    return { linked: false, notFound: true };
  }

  const userDoc = userSnap.docs[0];
  const prev = Array.isArray(userDoc.data().machineRefs)
    ? userDoc.data().machineRefs.map(refId).filter(Boolean)
    : [];
  const newMachineRef = db.collection("machines").doc(machineId);

  if (mode === "append") {
    await userDoc.ref.update({ machineRefs: FieldValue.arrayUnion(newMachineRef) });
    log.push(
      `Appended machines/${machineId} to machineRefs of user ${userDoc.id} (${email}). Previous: [${prev.join(", ") || "empty"}].`
    );
  } else {
    await userDoc.ref.update({ machineRefs: [newMachineRef] });
    log.push(
      `Set machineRefs = [machines/${machineId}] on user ${userDoc.id} (${email}). Previous: [${prev.join(", ") || "empty"}].`
    );
  }
  return { linked: true, notFound: false };
}

// Admin-SDK port of ohmyink-admin src/app/auth.ts findMatchingOrganisations.
async function findMatchingOrganisations(email) {
  if (!email) return [];
  const lower = email.toLowerCase();
  const domain = lower.split("@")[1] || "";
  const snap = await db.collection("organisation").get();
  const ids = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    const emails = Array.isArray(data.emails) ? data.emails : [];
    if (emails.some((e) => String(e).toLowerCase() === lower)) {
      ids.push(doc.id);
      continue;
    }
    const domains = Array.isArray(data.domains) ? data.domains : [];
    if (domain && domains.some((d) => String(d).toLowerCase() === domain)) {
      ids.push(doc.id);
    }
  }
  return ids;
}

// --- API handlers ----------------------------------------------------------

async function listMachines(res) {
  const snap = await db.collection("machines").get();
  const machines = snap.docs
    .map((d) => {
      const data = d.data();
      return {
        id: d.id,
        name: data.name || "(no name)",
        serialNumber: data.serialNumber || "",
        status: data.status || "",
        hasStudio: !!data.tattooStudioRef,
        hasOrg: !!data.organisationRef,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  sendJson(res, 200, { machines });
}

async function listOrganisations(res) {
  const snap = await db.collection("organisation").get();
  const organisations = snap.docs
    .map((d) => ({ id: d.id, name: d.data().name || "(no name)" }))
    .sort((a, b) => a.name.localeCompare(b.name));
  sendJson(res, 200, { organisations });
}

async function lookupUser(res, email) {
  if (!email) return sendJson(res, 400, { error: "Missing email" });
  const snap = await db
    .collection("users")
    .where("email", "==", email)
    .limit(1)
    .get();
  if (snap.empty) return sendJson(res, 200, { found: false });
  const doc = snap.docs[0];
  const data = doc.data();
  const machineRefs = Array.isArray(data.machineRefs) ? data.machineRefs : [];
  sendJson(res, 200, {
    found: true,
    uid: doc.id,
    display_name: data.display_name || data.displayName || "",
    userType: (data.user_type && data.user_type.type) || "",
    machineRefCount: machineRefs.length,
    machineRefIds: machineRefs.map(refId).filter(Boolean),
  });
}

async function createMachine(res, body) {
  const log = [];
  try {
    const {
      sourceId,
      newName,
      newDocId,
      resetArtists,
      userEmail,
      userLinkMode = "replace",
      organisationId,
      forceOrg,
    } = body || {};

    if (!sourceId) return sendJson(res, 400, { ok: false, error: "Missing sourceId", log });
    if (!newName || !newName.trim())
      return sendJson(res, 400, { ok: false, error: "Missing new machine name", log });

    // 1. read source
    const sourceRef = db.collection("machines").doc(sourceId);
    const sourceSnap = await sourceRef.get();
    if (!sourceSnap.exists)
      return sendJson(res, 404, { ok: false, error: `Source machine '${sourceId}' does not exist`, log });
    const sourceData = sourceSnap.data();
    log.push(`Read source machine '${sourceId}' (name: ${sourceData.name || "-"}).`);

    // 2. clone payload
    const clonedData = { ...sourceData, name: newName.trim() };

    // 3. re-stamp audit fields (string ISO, matching MachineDto/BaseDto)
    const nowIso = new Date().toISOString();
    clonedData.createdAt = nowIso;
    clonedData.updatedAt = nowIso;
    clonedData.createdBy = "clone-tool";
    clonedData.updatedBy = "clone-tool";
    clonedData.createdUsername = "clone-tool";
    clonedData.updatedUsername = "clone-tool";
    log.push("Reset createdAt / updatedAt and audit fields.");

    // 4. optionally reset artists
    if (resetArtists) {
      clonedData.tattooArtistsRefs = [];
      log.push("Reset tattooArtistsRefs to [].");
    }

    // 5. organisation handling
    const hasStudio = !!sourceData.tattooStudioRef;
    if (!hasStudio && !organisationId) {
      return sendJson(res, 400, {
        ok: false,
        error: "Source machine has no studio, so an organisation must be selected.",
        log,
      });
    }
    if (organisationId && (!hasStudio || forceOrg)) {
      clonedData.organisationRef = db.collection("organisation").doc(organisationId);
      log.push(
        `Set organisationRef to organisation/${organisationId}` +
        (hasStudio && forceOrg ? " (override; machine also has a studio)." : ".")
      );
    } else if (hasStudio) {
      log.push("Machine has tattooStudioRef; it inherits the organisation via the studio, so organisationRef is skipped.");
    }

    // 6. write new machine doc
    const newRef =
      newDocId && String(newDocId).trim()
        ? db.collection("machines").doc(String(newDocId).trim())
        : db.collection("machines").doc();
    if (newDocId && String(newDocId).trim()) {
      const existing = await newRef.get();
      if (existing.exists)
        return sendJson(res, 409, {
          ok: false,
          error: `Doc id '${newDocId}' already exists in 'machines'.`,
          log,
        });
    }
    await newRef.set(clonedData);
    const newMachineId = newRef.id;
    log.push(`Created new machine: machines/${newMachineId}`);

    // 7. link to user (optional)
    let userLinked = false;
    let userNotFound = false;
    if (userEmail && userEmail.trim()) {
      const r = await linkUserToMachine(userEmail.trim(), newMachineId, userLinkMode, log);
      userLinked = r.linked;
      userNotFound = r.notFound;
      if (userNotFound) log.push("Machine was created but is not linked yet. Use \"Link to user\" once the user record exists.");
    }

    sendJson(res, 200, { ok: true, newMachineId, userLinked, userNotFound, log });
  } catch (err) {
    log.push("ERROR: " + (err && err.message ? err.message : String(err)));
    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err), log });
  }
}

async function linkUser(res, body) {
  const log = [];
  try {
    const { machineId, userEmail, userLinkMode = "replace" } = body || {};
    if (!machineId) return sendJson(res, 400, { ok: false, error: "Missing machineId", log });
    if (!userEmail || !userEmail.trim())
      return sendJson(res, 400, { ok: false, error: "Missing userEmail", log });

    const machineSnap = await db.collection("machines").doc(machineId).get();
    if (!machineSnap.exists)
      return sendJson(res, 404, { ok: false, error: `Machine '${machineId}' does not exist`, log });

    const r = await linkUserToMachine(userEmail.trim(), machineId, userLinkMode, log);
    if (r.notFound) {
      return sendJson(res, 404, {
        ok: false,
        error:
          "No user record for this email yet. Have the person sign in once to the ohmyink-admin app, then try again.",
        log,
      });
    }
    sendJson(res, 200, { ok: true, linked: true, log });
  } catch (err) {
    log.push("ERROR: " + (err && err.message ? err.message : String(err)));
    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err), log });
  }
}

// Create a Firebase Auth account (if needed) and the users/{uid} document,
// mirroring ohmyink-admin src/app/auth.ts createUserDoc (what a first sign-in does).
async function createUser(res, body) {
  const log = [];
  try {
    const { email, password, displayName, organisationId } = body || {};
    const mail = (email || "").trim();
    if (!mail) return sendJson(res, 400, { ok: false, error: "Missing email", log });
    if (!password || String(password).length < 6)
      return sendJson(res, 400, { ok: false, error: "Password must be at least 6 characters", log });
    if (!organisationId)
      return sendJson(res, 400, { ok: false, error: "Missing organisationId (required so the user can sign in to admin.ohmy.ink)", log });
    const chosenOrgSnap = await db.collection("organisation").doc(organisationId).get();
    if (!chosenOrgSnap.exists)
      return sendJson(res, 400, { ok: false, error: `Organisation '${organisationId}' does not exist`, log });

    // 1. Firebase Auth account
    let userRecord;
    try {
      userRecord = await auth.getUserByEmail(mail);
      log.push(`Auth account already exists (uid ${userRecord.uid}); password left unchanged.`);
    } catch (e) {
      if (e && e.code === "auth/user-not-found") {
        userRecord = await auth.createUser({ email: mail, password: String(password) });
        log.push(`Created Firebase Auth account (uid ${userRecord.uid}).`);
      } else {
        throw e;
      }
    }
    const uid = userRecord.uid;

    // 2. users/{uid} document
    const userRef = db.collection("users").doc(uid);
    const chosenOrgRef = db.collection("organisation").doc(organisationId);
    const existing = await userRef.get();
    if (existing.exists) {
      // Ensure the chosen organisation is assigned so the user can sign in to admin.ohmy.ink.
      await userRef.update({ organisationRefs: FieldValue.arrayUnion(chosenOrgRef) });
      await chosenOrgRef.update({ userRefs: FieldValue.arrayUnion(userRef) });
      const cur = (await userRef.get()).data().organisationRefs || [];
      log.push(`users/${uid} already exists; ensured organisation/${organisationId} is assigned.`);
      return sendJson(res, 200, {
        ok: true,
        alreadyExisted: true,
        uid,
        email: mail,
        organisationIds: cur.map(refId).filter(Boolean),
        log,
      });
    }

    const name = (displayName || "").trim() || mail;
    const now = Timestamp.now();
    const matched = await findMatchingOrganisations(mail);
    const orgIds = Array.from(new Set([...matched, organisationId]));
    const userData = {
      uid,
      email: mail,
      display_name: name,
      photo_url: "",
      phone_number: "",
      alpha_tester: false,
      created_time: now,
      last_login: now,
      user_type: { type: "admin", updated_time: now },
      credit: {
        free: { token_count: 0, updated_time: now },
        paid: { token_count: 0, updated_time: now },
      },
    };
    userData.organisationRefs = orgIds.map((id) => db.collection("organisation").doc(id));
    await userRef.set(userData);
    log.push(
      `Created users/${uid} (display_name: ${name}, user_type: admin, organisations: [${orgIds.join(", ")}]).`
    );

    // 3. append user ref to each organisation's userRefs
    for (const id of orgIds) {
      await db
        .collection("organisation")
        .doc(id)
        .update({ userRefs: FieldValue.arrayUnion(userRef) });
      log.push(`Added user to organisation/${id} userRefs.`);
    }

    sendJson(res, 200, {
      ok: true,
      uid,
      email: mail,
      display_name: name,
      organisationIds: orgIds,
      log,
    });
  } catch (err) {
    log.push("ERROR: " + (err && err.message ? err.message : String(err)));
    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err), log });
  }
}

// --- router ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;

  try {
    if (req.method === "GET" && pathname === "/") {
      const html = fs.readFileSync(path.join(__dirname, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (req.method === "GET" && pathname === "/api/config")
      return sendJson(res, 200, { adminSignInUrl: ADMIN_SIGNIN_URL });
    if (req.method === "GET" && pathname === "/api/machines") return await listMachines(res);
    if (req.method === "GET" && pathname === "/api/organisations") return await listOrganisations(res);
    if (req.method === "GET" && pathname === "/api/user")
      return await lookupUser(res, (url.searchParams.get("email") || "").trim());
    if (req.method === "POST" && pathname === "/api/create-machine") {
      const body = await readBody(req);
      return await createMachine(res, body);
    }
    if (req.method === "POST" && pathname === "/api/link-user") {
      const body = await readBody(req);
      return await linkUser(res, body);
    }
    if (req.method === "POST" && pathname === "/api/create-user") {
      const body = await readBody(req);
      return await createUser(res, body);
    }
    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err && err.message ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Machine clone tool listening on http://${HOST}:${PORT}`);
  console.log("Press Ctrl+C to stop.");
});
