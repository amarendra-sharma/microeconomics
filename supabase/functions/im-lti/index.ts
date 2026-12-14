// im-lti — LTI 1.3 tool connector for the Intro Micro portal (microeconomics.macronations.com).
//
// Routes (all under /functions/v1/im-lti):
//   GET|POST /login   OIDC third-party login initiation (the LMS calls this first)
//   POST     /launch  id_token form-post from the LMS: verify, map user + course, hand off to the portal
//   GET      /jwks    this tool's public signing keys (LMS uses them for deep linking + grade service)
//   POST     /api     JSON actions for lti.html and the portal: dl_info, dl_sign, link_info, link, status, send_grades
//
// Tables: im_lti_* (service role only). See im_82_lti.sql.
// Deploy with verify_jwt = false: the LMS posts here without a Supabase JWT; every route does its own checks.

import { createClient } from "npm:@supabase/supabase-js@2";
import * as jose from "npm:jose@5";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PORTAL = (Deno.env.get("IM_LTI_PORTAL_URL") || "https://microeconomics.macronations.com").replace(/\/$/, "");
const FN_BASE = SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/im-lti";

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const C = "https://purl.imsglobal.org/spec/lti/claim/";
const DL = "https://purl.imsglobal.org/spec/lti-dl/claim/";
const AGS_CLAIM = "https://purl.imsglobal.org/spec/lti-ags/claim/endpoint";
const NRPS_CLAIM = "https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice";
const SCOPE_LINEITEM = "https://purl.imsglobal.org/spec/lti-ags/scope/lineitem";
const SCOPE_SCORE = "https://purl.imsglobal.org/spec/lti-ags/scope/score";
const GRADE_RESOURCE_ID = "mn-course-grade";
const GRADE_LABEL = "MacroNations course grade";

// Views a link may open, with the labels shown in the deep-linking picker.
const VIEWS: Record<string, string> = {
  home: "Course home",
  chapters: "Textbook",
  practice: "Graded chapter quizzes",
  arenas: "Arenas",
  myexams: "Exams",
  myassignments: "Assignments",
  mygrades: "My grades",
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// ---------------------------------------------------------------- helpers
class LtiError extends Error {}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
function redirect(url: string): Response {
  return new Response(null, { status: 303, headers: { Location: url, "Cache-Control": "no-store" } });
}
function messagePage(text: string): Response {
  return redirect(PORTAL + "/lti.html#msg=" + encodeURIComponent(text));
}
function randomToken(bytes = 32): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256hex(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function readParams(req: Request): Promise<URLSearchParams> {
  const url = new URL(req.url);
  const p = new URLSearchParams(url.search);
  if (req.method === "POST") {
    const ct = req.headers.get("content-type") || "";
    if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
      const f = await req.formData();
      for (const [k, v] of f.entries()) if (typeof v === "string") p.set(k, v);
    }
  }
  return p;
}
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

async function one(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row | null> {
  const r = await q;
  if (r.error) throw new Error(String((r.error as { message?: string }).message || r.error));
  return (r.data as Row) || null;
}

// ---------------------------------------------------------------- keys
let toolKeyCache: { kid: string; priv: jose.KeyLike; pub: jose.JWK } | null = null;

async function toolKey() {
  if (toolKeyCache) return toolKeyCache;
  let row = await one(db.from("im_lti_tool_key").select("*").eq("active", true).order("created_at", { ascending: true }).limit(1).maybeSingle());
  if (!row) {
    const { publicKey, privateKey } = await jose.generateKeyPair("RS256", { extractable: true, modulusLength: 2048 });
    const kid = randomToken(8);
    const pub = { ...(await jose.exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
    const priv = { ...(await jose.exportJWK(privateKey)), kid, alg: "RS256" };
    await db.from("im_lti_tool_key").insert({ kid, public_jwk: pub, private_jwk: priv });
    // Re-read: if two requests raced, both settle on the oldest key.
    row = await one(db.from("im_lti_tool_key").select("*").eq("active", true).order("created_at", { ascending: true }).limit(1).maybeSingle());
  }
  if (!row) throw new Error("no tool key");
  toolKeyCache = { kid: row.kid, priv: (await jose.importJWK(row.private_jwk, "RS256")) as jose.KeyLike, pub: row.public_jwk };
  return toolKeyCache;
}

const remoteSets = new Map<string, ReturnType<typeof jose.createRemoteJWKSet>>();
function platformKeys(p: Row) {
  if (p.jwks_json) return jose.createLocalJWKSet(p.jwks_json as jose.JSONWebKeySet);
  if (!p.jwks_url) throw new LtiError("This LMS registration has no signing keys configured.");
  let s = remoteSets.get(p.jwks_url);
  if (!s) { s = jose.createRemoteJWKSet(new URL(p.jwks_url)); remoteSets.set(p.jwks_url, s); }
  return s;
}

// ---------------------------------------------------------------- login
async function handleLogin(req: Request): Promise<Response> {
  const p = await readParams(req);
  const iss = p.get("iss");
  const loginHint = p.get("login_hint");
  if (!iss || !loginHint) return messagePage("The LMS did not send a complete sign-in request (missing iss or login_hint).");
  const clientId = p.get("client_id");
  let q = db.from("im_lti_platform").select("*").eq("issuer", iss).eq("is_active", true);
  if (clientId) q = q.eq("client_id", clientId);
  const r = await q;
  if (r.error) throw new Error(r.error.message);
  const rows = (r.data || []) as Row[];
  if (rows.length !== 1) {
    return messagePage(rows.length ? "More than one MacroNations registration matches this LMS; it must send client_id." : "This LMS is not registered with MacroNations.");
  }
  const platform = rows[0];
  const state = randomToken();
  const nonce = randomToken();
  const ins = await db.from("im_lti_state").insert({ state, nonce, platform_id: platform.id, target_link_uri: p.get("target_link_uri") });
  if (ins.error) throw new Error(ins.error.message);
  if (Math.random() < 0.05) {
    await db.from("im_lti_state").delete().lt("created_at", new Date(Date.now() - 86400000).toISOString());
    await db.from("im_lti_ticket").delete().lt("expires_at", new Date(Date.now() - 86400000).toISOString());
  }
  const auth = new URL(platform.auth_login_url);
  const set = (k: string, v: string | null) => { if (v) auth.searchParams.set(k, v); };
  set("scope", "openid");
  set("response_type", "id_token");
  set("response_mode", "form_post");
  set("prompt", "none");
  set("client_id", platform.client_id);
  set("redirect_uri", FN_BASE + "/launch");
  set("login_hint", loginHint);
  set("lti_message_hint", p.get("lti_message_hint"));
  set("state", state);
  set("nonce", nonce);
  return redirect(auth.toString());
}

// ---------------------------------------------------------------- identity
function hasRole(roles: string[], re: RegExp) { return roles.some((r) => re.test(r)); }

async function resolveUser(platform: Row, trustEmail: boolean, sub: string, email: string | null, name: string | null): Promise<{ uid: string; email: string }> {
  const linked = await one(db.from("im_lti_user").select("user_id,email").eq("platform_id", platform.id).eq("lti_sub", sub).maybeSingle());
  let uid: string | null = linked ? linked.user_id : null;
  let acctEmail: string | null = linked ? linked.email : null;

  if (!uid) {
    // Only a school's own LMS (trust_email) may claim an existing account by email.
    // Anything else gets its own account keyed to (platform, sub).
    const useReal = trustEmail && email;
    acctEmail = useReal ? String(email).toLowerCase() : "lti-" + (await sha256hex(platform.id + "|" + sub)).slice(0, 20) + "@lti.macronations.com";
    const found = await db.rpc("im_lti_find_auth_user", { p_email: acctEmail });
    if (found.error) throw new Error(found.error.message);
    uid = (found.data as string | null) || null;
    if (uid) {
      const person = await one(db.from("im_person").select("role").eq("user_id", uid).maybeSingle());
      if (person && person.role === "admin") {
        throw new LtiError("This email belongs to a MacroNations administrator account. LMS sign-in is turned off for administrator accounts; sign in at the portal directly.");
      }
    } else {
      const cr = await db.auth.admin.createUser({ email: acctEmail, email_confirm: true, user_metadata: { full_name: name || undefined, lti: true } });
      if (cr.error || !cr.data.user) throw new Error("could not create account: " + (cr.error ? cr.error.message : "unknown"));
      uid = cr.data.user.id;
    }
    const li = await db.from("im_lti_user").insert({ platform_id: platform.id, lti_sub: sub, user_id: uid, email: acctEmail });
    if (li.error && !/duplicate/i.test(li.error.message)) throw new Error(li.error.message);
  }

  // Profile row (the enrollment FK needs it) and a real name for the roster.
  await db.from("im_person").upsert({ user_id: uid, email: acctEmail, full_name: name || null }, { onConflict: "user_id", ignoreDuplicates: true });
  if (name) {
    const person = await one(db.from("im_person").select("full_name").eq("user_id", uid).maybeSingle());
    const cur = person ? String(person.full_name || "") : "";
    if (!cur || cur.indexOf("@") >= 0) await db.from("im_person").update({ full_name: name }).eq("user_id", uid);
  }
  if (!acctEmail) {
    const u = await db.auth.admin.getUserById(uid!);
    acctEmail = u.data && u.data.user ? (u.data.user.email || null) : null;
  }
  if (!acctEmail) throw new Error("account has no email");
  return { uid: uid!, email: acctEmail };
}

async function handoffUrl(email: string, courseId: string, view: string): Promise<string> {
  const g = await db.auth.admin.generateLink({ type: "magiclink", email });
  if (g.error || !g.data || !g.data.properties) throw new Error("could not start session: " + (g.error ? g.error.message : "unknown"));
  const th = g.data.properties.hashed_token;
  return PORTAL + "/index.html#lti_th=" + encodeURIComponent(th) + "&lti_course=" + encodeURIComponent(courseId) + "&lti_view=" + encodeURIComponent(view);
}

async function recordResourceLink(platform: Row, payload: Row, courseId: string) {
  const rl = payload[C + "resource_link"];
  if (!rl || !rl.id) return;
  const ags = payload[AGS_CLAIM] || {};
  const nrps = payload[NRPS_CLAIM] || {};
  const ctx = payload[C + "context"] || {};
  await db.from("im_lti_resource_link").upsert({
    platform_id: platform.id,
    resource_link_id: String(rl.id),
    context_id: ctx.id ? String(ctx.id) : null,
    deployment_id: payload[C + "deployment_id"] || null,
    course_id: courseId,
    title: rl.title || null,
    lineitem_url: ags.lineitem || null,
    lineitems_url: ags.lineitems || null,
    ags_scopes: Array.isArray(ags.scope) ? ags.scope : [],
    nrps_url: nrps.context_memberships_url || null,
    updated_at: new Date().toISOString(),
  }, { onConflict: "platform_id,resource_link_id" });
}

async function grantAccess(platform: Row, courseId: string, uid: string, email: string, staff: boolean, isTA: boolean) {
  const course = await one(db.from("im_course").select("id,title,term,owner_id").eq("id", courseId).maybeSingle());
  if (!course) throw new LtiError("The MacroNations course linked to this LMS course no longer exists.");
  if (staff) {
    if (String(course.owner_id) === uid) return course;
    if (platform.grant_staff) {
      await db.from("im_course_staff").upsert({
        course_id: courseId, user_id: uid, email, staff_role: "ta",
        can_view_roster: true, can_view_grades: true, can_grade: true, added_by: "lti",
      }, { onConflict: "course_id,user_id", ignoreDuplicates: true });
    }
    return course;
  }
  const ex = await one(db.from("im_enrollment").select("id,status").eq("course_id", courseId).eq("student_id", uid).maybeSingle());
  if (!ex) {
    const active = platform.enroll_status === "active";
    const ins = await db.from("im_enrollment").insert({
      user_id: uid, student_id: uid, course_id: courseId, status: platform.enroll_status, source: "lti",
      title: course.title, term: course.term, activated_at: active ? new Date().toISOString() : null,
    });
    if (ins.error && !/duplicate/i.test(ins.error.message)) throw new Error(ins.error.message);
  } else if (ex.status === "pending" && platform.enroll_status === "active") {
    await db.from("im_enrollment").update({ status: "active", activated_at: new Date().toISOString() }).eq("id", ex.id);
  }
  // 'revoked' (dropped by the instructor) is left alone on purpose.
  return course;
}

function pickView(payload: Row, targetLinkUri: string | null, staff: boolean): string {
  const custom = payload[C + "custom"] || {};
  let v = custom.view ? String(custom.view) : "";
  if (!v && targetLinkUri) { try { v = new URL(targetLinkUri).searchParams.get("view") || ""; } catch (_e) { v = ""; } }
  if (!v) { try { v = new URL(String(payload[C + "target_link_uri"] || "")).searchParams.get("view") || ""; } catch (_e) { v = ""; } }
  if (staff && (!v || v === "home")) return "home";
  return VIEWS[v] ? v : "home";
}

// ---------------------------------------------------------------- launch
async function handleLaunch(req: Request): Promise<Response> {
  const p = await readParams(req);
  if (p.get("error")) return messagePage("The LMS reported a sign-in error: " + (p.get("error_description") || p.get("error")));
  const idToken = p.get("id_token");
  const state = p.get("state");
  if (!idToken || !state) return messagePage("The LMS did not send a complete launch (missing id_token or state).");

  // Single-use state, at most 10 minutes old.
  const st = await one(db.from("im_lti_state").update({ used_at: new Date().toISOString() }).eq("state", state).is("used_at", null).select("*").maybeSingle());
  if (!st) return messagePage("This sign-in link has already been used or has expired. Go back to your course and click the MacroNations link again.");
  if (Date.now() - new Date(st.created_at).getTime() > 10 * 60 * 1000) return messagePage("This sign-in took too long and expired. Click the MacroNations link in your course again.");

  const platform = await one(db.from("im_lti_platform").select("*").eq("id", st.platform_id).maybeSingle());
  if (!platform || !platform.is_active) return messagePage("This LMS is not registered with MacroNations.");

  let payload: Row;
  try {
    const v = await jose.jwtVerify(idToken, platformKeys(platform), {
      issuer: platform.issuer, audience: platform.client_id, algorithms: ["RS256"], maxTokenAge: "10 minutes", clockTolerance: 60,
    });
    payload = v.payload as Row;
  } catch (e) {
    return messagePage("The launch from your LMS could not be verified (" + (e instanceof Error ? e.message : String(e)) + ").");
  }
  if (payload.nonce !== st.nonce) return messagePage("The launch could not be verified (nonce mismatch).");
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== platform.client_id) return messagePage("The launch could not be verified (azp).");
  if (payload[C + "version"] !== "1.3.0") return messagePage("Only LTI 1.3 launches are supported.");
  const dep = payload[C + "deployment_id"] ? String(payload[C + "deployment_id"]) : "";
  if (!dep) return messagePage("The launch has no deployment id.");
  // Every install (deployment) must be listed in im_lti_deployment, unless this registration allows auto-registration.
  let depRow = await one(db.from("im_lti_deployment").select("*").eq("platform_id", platform.id).eq("deployment_id", dep).maybeSingle());
  if (depRow && !depRow.is_active) return messagePage("This LMS installation of MacroNations has been turned off. Ask your LMS administrator to contact MacroNations.");
  if (!depRow) {
    if (!platform.auto_register_deployments) {
      return messagePage("This LMS installation of MacroNations isn't registered yet. Ask your LMS administrator to send MacroNations this deployment ID: " + dep);
    }
    await db.from("im_lti_deployment").upsert({ platform_id: platform.id, deployment_id: dep, label: "auto-registered" }, { onConflict: "platform_id,deployment_id", ignoreDuplicates: true });
    depRow = { deployment_id: dep, default_course_id: null, trust_email: null };
  }
  const defaultCourse: string | null = depRow.default_course_id || platform.default_course_id || null;
  const trustEmail: boolean = depRow.trust_email === null || depRow.trust_email === undefined ? !!platform.trust_email : !!depRow.trust_email;
  const sub = payload.sub ? String(payload.sub) : "";
  if (!sub) return messagePage("Anonymous launches are not supported; MacroNations needs to know who you are.");

  const roles: string[] = Array.isArray(payload[C + "roles"]) ? payload[C + "roles"] : [];
  const isTA = hasRole(roles, /#TeachingAssistant$/);
  const staff = isTA || hasRole(roles, /membership#(Instructor|ContentDeveloper|Administrator|Mentor)$/);
  const ctx = payload[C + "context"] || {};
  if (!ctx.id) return messagePage("MacroNations must be launched from inside a course.");
  const name = payload.name || [payload.given_name, payload.family_name].filter(Boolean).join(" ") || null;
  const email = payload.email ? String(payload.email) : null;
  const msgType = payload[C + "message_type"];

  try {
    const who = await resolveUser(platform, trustEmail, sub, email, name);

    // Which MacroNations course is this LMS course?
    let link = await one(db.from("im_lti_context").select("course_id").eq("platform_id", platform.id).eq("deployment_id", dep).eq("context_id", String(ctx.id)).maybeSingle());
    if (!link && defaultCourse) {
      await db.from("im_lti_context").upsert({ platform_id: platform.id, context_id: String(ctx.id), deployment_id: dep, course_id: defaultCourse, context_title: ctx.title || ctx.label || null, linked_by: "default" }, { onConflict: "platform_id,deployment_id,context_id", ignoreDuplicates: true });
      link = { course_id: defaultCourse };
    }

    if (msgType === "LtiDeepLinkingRequest") {
      if (!staff) return messagePage("Only instructors can add MacroNations links to a course.");
      const settings = payload[DL + "deep_linking_settings"] || {};
      if (!settings.deep_link_return_url) return messagePage("The LMS did not say where to return the links.");
      const id = randomToken();
      await db.from("im_lti_ticket").insert({
        id, kind: "deeplink", platform_id: platform.id, user_id: who.uid,
        payload: { deployment_id: dep, return_url: settings.deep_link_return_url, data: settings.data || null, accept_multiple: settings.accept_multiple !== false, course_id: link ? link.course_id : null, context_title: ctx.title || null },
      });
      return redirect(PORTAL + "/lti.html#dl=" + id);
    }
    if (msgType !== "LtiResourceLinkRequest") return messagePage("Unsupported LTI message type: " + msgType);

    if (!link) {
      if (staff && trustEmail) {
        const id = randomToken();
        await db.from("im_lti_ticket").insert({ id, kind: "link", platform_id: platform.id, user_id: who.uid, payload: { context_id: String(ctx.id), context_title: ctx.title || ctx.label || null, deployment_id: dep, launch: payload, target: st.target_link_uri } });
        return redirect(PORTAL + "/lti.html#link=" + id);
      }
      return messagePage(staff
        ? "This LMS course is not connected to a MacroNations course yet, and this LMS registration does not allow instructors to connect courses themselves. Contact MacroNations to link it."
        : "Your instructor has not connected this course to MacroNations yet. Please check back once they have.");
    }

    await grantAccess(platform, link.course_id, who.uid, who.email, staff, isTA);
    await recordResourceLink(platform, payload, link.course_id);
    return redirect(await handoffUrl(who.email, link.course_id, pickView(payload, st.target_link_uri, staff)));
  } catch (e) {
    if (e instanceof LtiError) return messagePage(e.message);
    console.error("launch failed", e);
    return messagePage("MacroNations could not complete the sign-in. Please try again; if it keeps happening, tell your instructor.");
  }
}

// ---------------------------------------------------------------- grade service (AGS)
async function platformToken(platform: Row, scopes: string[]): Promise<string> {
  if (!platform.auth_token_url) throw new LtiError("This LMS registration has no token URL, so grades cannot be sent.");
  const k = await toolKey();
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new jose.SignJWT({ jti: randomToken(16) })
    .setProtectedHeader({ alg: "RS256", kid: k.kid, typ: "JWT" })
    .setIssuer(platform.client_id).setSubject(platform.client_id).setAudience(platform.auth_token_url)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(k.priv);
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
    scope: scopes.join(" "),
  });
  const r = await fetch(platform.auth_token_url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.access_token) throw new LtiError("The LMS refused the grade-service token (" + r.status + " " + (t.error_description || t.error || "") + ").");
  return t.access_token;
}

async function findOrCreateLineItem(rl: Row, token: string): Promise<string> {
  if (rl.lineitem_url) return rl.lineitem_url;
  if (!rl.lineitems_url) throw new LtiError("no line item");
  const u = new URL(rl.lineitems_url);
  u.searchParams.set("resource_id", GRADE_RESOURCE_ID);
  const g = await fetch(u.toString(), { headers: { Authorization: "Bearer " + token, Accept: "application/vnd.ims.lis.v2.lineitemcontainer+json" } });
  if (g.ok) {
    const items = await g.json().catch(() => []);
    if (Array.isArray(items)) {
      const hit = items.find((x: Row) => x && x.resourceId === GRADE_RESOURCE_ID);
      if (hit && hit.id) return hit.id;
    }
  }
  const c = await fetch(rl.lineitems_url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/vnd.ims.lis.v2.lineitem+json", Accept: "application/vnd.ims.lis.v2.lineitem+json" },
    body: JSON.stringify({ scoreMaximum: 100, label: GRADE_LABEL, resourceId: GRADE_RESOURCE_ID, resourceLinkId: rl.resource_link_id }),
  });
  const li = await c.json().catch(() => ({}));
  if (!c.ok || !li.id) throw new LtiError("The LMS would not create a gradebook column (" + c.status + ").");
  return li.id;
}

function scoresUrl(lineitem: string): string {
  const u = new URL(lineitem);
  u.pathname = u.pathname.replace(/\/$/, "") + "/scores";
  return u.toString();
}

async function callerFor(req: Request): Promise<string> {
  const h = req.headers.get("authorization") || "";
  const tok = h.replace(/^Bearer\s+/i, "");
  if (!tok) throw new LtiError("Sign in first.");
  const u = await db.auth.getUser(tok);
  if (u.error || !u.data.user) throw new LtiError("Your session has expired; sign in again.");
  return u.data.user.id;
}
async function requireAdmin(req: Request): Promise<string> {
  const uid = await callerFor(req);
  const p = await one(db.from("im_person").select("role").eq("user_id", uid).maybeSingle());
  if (!p || p.role !== "admin") throw new LtiError("Administrator access required.");
  return uid;
}
async function canManage(uid: string, courseId: string): Promise<boolean> {
  const c = await one(db.from("im_course").select("owner_id").eq("id", courseId).maybeSingle());
  if (!c) return false;
  if (String(c.owner_id) === uid) return true;
  const p = await one(db.from("im_person").select("role").eq("user_id", uid).maybeSingle());
  if (p && p.role === "admin") return true;
  const s = await one(db.from("im_course_staff").select("can_grade").eq("course_id", courseId).eq("user_id", uid).maybeSingle());
  return !!(s && s.can_grade);
}

async function sendGrades(uid: string, courseId: string, scores: Row[]): Promise<Row> {
  const r = await db.from("im_lti_resource_link").select("*").eq("course_id", courseId);
  if (r.error) throw new Error(r.error.message);
  const links = ((r.data || []) as Row[]).filter((l) => (l.lineitem_url || l.lineitems_url) && (l.ags_scopes || []).indexOf(SCOPE_SCORE) >= 0);
  if (!links.length) throw new LtiError("No LMS link for this course has grade sending enabled yet. Launch MacroNations once from a graded LMS link (or add one with deep linking and tick the grade box).");
  let sent = 0, skipped = 0, failed = 0;
  const errors: string[] = [];
  const doneLineItems = new Set<string>();
  const byPlatform = new Map<string, Row[]>();
  for (const l of links) { const a = byPlatform.get(l.platform_id) || []; a.push(l); byPlatform.set(l.platform_id, a); }
  for (const [pid, pl] of byPlatform) {
    const platform = await one(db.from("im_lti_platform").select("*").eq("id", pid).maybeSingle());
    if (!platform) continue;
    const users = await db.from("im_lti_user").select("lti_sub,user_id").eq("platform_id", pid);
    const subOf = new Map<string, string>();
    for (const u of (users.data || []) as Row[]) subOf.set(String(u.user_id), String(u.lti_sub));
    const scopes = [SCOPE_SCORE];
    if (pl.some((l) => !l.lineitem_url && (l.ags_scopes || []).indexOf(SCOPE_LINEITEM) >= 0)) scopes.push(SCOPE_LINEITEM);
    const token = await platformToken(platform, scopes);
    for (const l of pl) {
      let li: string;
      try { li = await findOrCreateLineItem(l, token); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); continue; }
      if (doneLineItems.has(li)) continue;
      doneLineItems.add(li);
      const url = scoresUrl(li);
      for (const s of scores) {
        const sub = subOf.get(String(s.student_id));
        const val = Number(s.score);
        if (!sub || !isFinite(val)) { skipped++; continue; }
        const given = Math.round(Math.max(0, Math.min(1, val)) * 1000) / 10;
        const pr = await fetch(url, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/vnd.ims.lis.v1.score+json" },
          body: JSON.stringify({ userId: sub, scoreGiven: given, scoreMaximum: 100, activityProgress: "Completed", gradingProgress: "FullyGraded", timestamp: new Date().toISOString() }),
        });
        if (pr.ok) sent++;
        else { failed++; if (errors.length < 5) errors.push("score " + pr.status + " " + (await pr.text()).slice(0, 160)); }
      }
    }
  }
  await db.from("im_lti_grade_sync").insert({ course_id: courseId, sent_by: uid, sent, skipped, failed, detail: { errors } });
  return { ok: true, sent, skipped, failed, errors };
}

// ---------------------------------------------------------------- api
async function takeTicket(id: string, kind: string, consume: boolean): Promise<Row> {
  if (!id) throw new LtiError("Missing ticket.");
  const t = await one(db.from("im_lti_ticket").select("*").eq("id", id).eq("kind", kind).maybeSingle());
  if (!t || t.used_at || new Date(t.expires_at).getTime() < Date.now()) throw new LtiError("This page has expired. Go back to your LMS and start again.");
  if (consume) {
    const u = await one(db.from("im_lti_ticket").update({ used_at: new Date().toISOString() }).eq("id", id).is("used_at", null).select("id").maybeSingle());
    if (!u) throw new LtiError("This page has already been used. Go back to your LMS and start again.");
  }
  return t;
}

async function handleApi(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  try {
    if (action === "dl_info") {
      const t = await takeTicket(String(body.ticket || ""), "deeplink", false);
      const views = Object.keys(VIEWS).map((k) => ({ view: k, title: VIEWS[k] }));
      return json({ ok: true, views, accept_multiple: !!t.payload.accept_multiple, context_title: t.payload.context_title || null });
    }
    if (action === "dl_sign") {
      const t = await takeTicket(String(body.ticket || ""), "deeplink", true);
      const platform = await one(db.from("im_lti_platform").select("*").eq("id", t.platform_id).maybeSingle());
      if (!platform) throw new LtiError("Registration not found.");
      let picks = Array.isArray(body.items) ? body.items as Row[] : [];
      picks = picks.filter((x) => x && VIEWS[String(x.view)]);
      if (!t.payload.accept_multiple) picks = picks.slice(0, 1);
      const items = picks.map((x) => {
        const v = String(x.view);
        const item: Row = { type: "ltiResourceLink", title: "MacroNations: " + VIEWS[v], url: FN_BASE + "/launch?view=" + v, custom: { view: v } };
        if (x.grade) item.lineItem = { scoreMaximum: 100, label: GRADE_LABEL, resourceId: GRADE_RESOURCE_ID };
        return item;
      });
      const k = await toolKey();
      const now = Math.floor(Date.now() / 1000);
      const claims: Row = {
        nonce: randomToken(16),
        [C + "message_type"]: "LtiDeepLinkingResponse",
        [C + "version"]: "1.3.0",
        [C + "deployment_id"]: t.payload.deployment_id,
        [DL + "content_items"]: items,
        [DL + "msg"]: items.length ? "MacroNations links added." : "No MacroNations links were added.",
      };
      if (t.payload.data) claims[DL + "data"] = t.payload.data;
      const jwt = await new jose.SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: k.kid, typ: "JWT" })
        .setIssuer(platform.client_id).setAudience(platform.issuer).setIssuedAt(now).setExpirationTime(now + 600).sign(k.priv);
      return json({ ok: true, return_url: t.payload.return_url, jwt });
    }
    if (action === "link_info") {
      const t = await takeTicket(String(body.ticket || ""), "link", false);
      const r = await db.from("im_course").select("id,title,term").eq("owner_id", t.user_id).eq("is_active", true).order("created_at", { ascending: false });
      return json({ ok: true, context_title: t.payload.context_title || null, courses: r.data || [] });
    }
    if (action === "link") {
      const t = await takeTicket(String(body.ticket || ""), "link", true);
      const courseId = String(body.course_id || "");
      const c = await one(db.from("im_course").select("id,owner_id").eq("id", courseId).maybeSingle());
      if (!c || String(c.owner_id) !== String(t.user_id)) throw new LtiError("You can only connect a course you own.");
      const platform = await one(db.from("im_lti_platform").select("*").eq("id", t.platform_id).maybeSingle());
      if (!platform) throw new LtiError("Registration not found.");
      const dr = await one(db.from("im_lti_deployment").select("is_active").eq("platform_id", platform.id).eq("deployment_id", t.payload.deployment_id).maybeSingle());
      if (!dr || !dr.is_active) throw new LtiError("This LMS installation is no longer registered with MacroNations.");
      await db.from("im_lti_context").upsert({ platform_id: platform.id, context_id: t.payload.context_id, deployment_id: t.payload.deployment_id, course_id: courseId, context_title: t.payload.context_title, linked_by: t.user_id }, { onConflict: "platform_id,deployment_id,context_id" });
      await recordResourceLink(platform, t.payload.launch || {}, courseId);
      const u = await db.auth.admin.getUserById(String(t.user_id));
      const em = u.data && u.data.user ? u.data.user.email : null;
      if (!em) throw new LtiError("Account not found.");
      return json({ ok: true, redirect: await handoffUrl(em, courseId, "home") });
    }
    if (action === "status") {
      const uid = await callerFor(req);
      const courseId = String(body.course_id || "");
      if (!(await canManage(uid, courseId))) return json({ ok: true, linked: false, grades: false });
      const ctx = await db.from("im_lti_context").select("context_id", { count: "exact", head: true }).eq("course_id", courseId);
      const rl = await db.from("im_lti_resource_link").select("lineitem_url,lineitems_url,ags_scopes").eq("course_id", courseId);
      const grades = ((rl.data || []) as Row[]).some((l) => (l.lineitem_url || l.lineitems_url) && (l.ags_scopes || []).indexOf(SCOPE_SCORE) >= 0);
      const last = await one(db.from("im_lti_grade_sync").select("created_at,sent,skipped,failed").eq("course_id", courseId).order("created_at", { ascending: false }).limit(1).maybeSingle());
      return json({ ok: true, linked: (ctx.count || 0) > 0, grades, last });
    }
    if (action === "send_grades") {
      const uid = await callerFor(req);
      const courseId = String(body.course_id || "");
      if (!(await canManage(uid, courseId))) throw new LtiError("You can't send grades for this course.");
      const scores = Array.isArray(body.scores) ? body.scores : [];
      return json(await sendGrades(uid, courseId, scores));
    }
    if (action.indexOf("admin_") === 0) {
      await requireAdmin(req);
      if (action === "admin_list") {
        const [pl, dp, cx, sy, cs] = await Promise.all([
          db.from("im_lti_platform").select("id,name,issuer,client_id,auth_login_url,auth_token_url,jwks_url,jwks_json,default_course_id,trust_email,grant_staff,enroll_status,auto_register_deployments,is_active,created_at").order("created_at"),
          db.from("im_lti_deployment").select("*").order("created_at"),
          db.from("im_lti_context").select("platform_id,deployment_id,context_id,context_title,course_id,linked_by,created_at").order("created_at", { ascending: false }),
          db.from("im_lti_grade_sync").select("course_id,sent_by,sent,skipped,failed,created_at").order("created_at", { ascending: false }).limit(20),
          db.from("im_course").select("id,title,term,owner_id,is_active").order("created_at", { ascending: false }),
        ]);
        for (const r of [pl, dp, cx, sy, cs]) if (r.error) throw new Error(r.error.message);
        const users = await db.from("im_lti_user").select("platform_id", { count: "exact", head: false });
        const userCount: Record<string, number> = {};
        for (const u of (users.data || []) as Row[]) userCount[u.platform_id] = (userCount[u.platform_id] || 0) + 1;
        const platforms = ((pl.data || []) as Row[]).map((p) => ({ ...p, has_static_keys: !!p.jwks_json, jwks_json: undefined, users: userCount[p.id] || 0 }));
        return json({
          ok: true,
          tool: { login: FN_BASE + "/login", launch: FN_BASE + "/launch", redirect: FN_BASE + "/launch", jwks: FN_BASE + "/jwks", deep_link: FN_BASE + "/launch" },
          platforms, deployments: dp.data || [], contexts: cx.data || [], syncs: sy.data || [], courses: cs.data || [],
        });
      }
      if (action === "admin_save_platform") {
        const b = body.platform || {};
        const https = (v: unknown, required: boolean) => {
          const t = String(v || "").trim();
          if (!t) { if (required) throw new LtiError("Missing a required URL."); return null; }
          if (!/^https:\/\//i.test(t)) throw new LtiError("URLs must start with https://  (" + t + ")");
          return t;
        };
        const row: Row = {
          name: String(b.name || "").trim(),
          issuer: String(b.issuer || "").trim(),
          client_id: String(b.client_id || "").trim(),
          auth_login_url: https(b.auth_login_url, true),
          auth_token_url: https(b.auth_token_url, false),
          jwks_url: https(b.jwks_url, false),
          default_course_id: b.default_course_id ? String(b.default_course_id) : null,
          trust_email: !!b.trust_email,
          grant_staff: b.grant_staff !== false,
          enroll_status: b.enroll_status === "pending" ? "pending" : "active",
          auto_register_deployments: !!b.auto_register_deployments,
          is_active: b.is_active !== false,
        };
        if (!row.name || !row.issuer || !row.client_id) throw new LtiError("Name, issuer and client ID are required.");
        if (!row.jwks_url) throw new LtiError("The LMS keys (JWKS) URL is required.");
        const q = b.id ? db.from("im_lti_platform").update(row).eq("id", String(b.id)).select("id").maybeSingle()
                       : db.from("im_lti_platform").insert(row).select("id").maybeSingle();
        const r = await q;
        if (r.error) throw new LtiError(/duplicate/i.test(r.error.message) ? "A registration with this issuer and client ID already exists." : r.error.message);
        remoteSets.clear();
        return json({ ok: true, id: r.data ? (r.data as Row).id : b.id });
      }
      if (action === "admin_save_deployment") {
        const b = body.deployment || {};
        const pid = String(b.platform_id || ""), did = String(b.deployment_id || "").trim();
        if (!pid || !did) throw new LtiError("Choose a registration and enter the deployment ID.");
        const te = b.trust_email === true || b.trust_email === false ? b.trust_email : null;
        const r = await db.from("im_lti_deployment").upsert({
          platform_id: pid, deployment_id: did, label: String(b.label || "").trim() || null,
          default_course_id: b.default_course_id ? String(b.default_course_id) : null,
          trust_email: te, is_active: b.is_active !== false,
        }, { onConflict: "platform_id,deployment_id" });
        if (r.error) throw new LtiError(r.error.message);
        return json({ ok: true });
      }
      if (action === "admin_unlink_context") {
        const r = await db.from("im_lti_context").delete()
          .eq("platform_id", String(body.platform_id || "")).eq("deployment_id", String(body.deployment_id || "")).eq("context_id", String(body.context_id || ""));
        if (r.error) throw new LtiError(r.error.message);
        return json({ ok: true });
      }
    }
    return json({ ok: false, error: "unknown action" }, 400);
  } catch (e) {
    if (e instanceof LtiError) return json({ ok: false, error: e.message }, 400);
    console.error("api failed", action, e);
    return json({ ok: false, error: "Server error." }, 500);
  }
}

// ---------------------------------------------------------------- router
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^.*\/im-lti/, "") || "/";
  try {
    if (path === "/login" || path === "/login/") return await handleLogin(req);
    if (path === "/launch" || path === "/launch/") return await handleLaunch(req);
    if (path === "/jwks" || path === "/jwks/") {
      const k = await toolKey();
      return new Response(JSON.stringify({ keys: [k.pub] }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
    }
    if (path === "/api" || path === "/api/") return await handleApi(req);
    return json({ ok: true, service: "im-lti", login: FN_BASE + "/login", launch: FN_BASE + "/launch", jwks: FN_BASE + "/jwks" });
  } catch (e) {
    console.error("im-lti failed", path, e);
    if (path.indexOf("/api") === 0) return json({ ok: false, error: "Server error." }, 500);
    return messagePage("MacroNations could not complete the request. Please try again.");
  }
});
