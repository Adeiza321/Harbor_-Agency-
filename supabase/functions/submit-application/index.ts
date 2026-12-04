import { createClient } from "npm:@supabase/supabase-js@2";
import { loadBrand, sendBrevo } from "./brand.ts";
import { newReferralToken, referralEmail } from "./referral.ts";
import { assignApplication } from "../inbox/assign.ts";
import { sendReceived } from "./received.ts";

// Public, unauthenticated endpoint: the front door for every inbound source (the public apply
// page at /?apply=<job link_slug>, a paste-in from Indeed/LinkedIn, a manual entry tool, a webhook
// from a job board) to land a candidate in Pronext's Inbox (`applications` table, status 'new'),
// where Rec Ops / Admins assign it to a recruiter (inbox function) or dismiss it.
//
// This is deliberately the ONLY writer of unauthenticated data: it validates, rate-limits
// by simple dedupe, and uses the service role to get past RLS (applications is staff-only
// otherwise) so no other part of the surface area needs to be opened up.
// Sources: career_page (apply page), outreach (apply button in an outreach email), referral
// (someone referring a friend, with `referrer`), and the job-board / manual ones below.
// A CV, when sent, is stored privately at resumes/applications/<application id>/<file>.
// A referral also emails the person referred (through Brevo): who referred them, for which role,
// and "I'm interested" (referral.ts). Until they say yes, the Inbox can only view the referral.
// Someone can refer at most 10 people a day. Bots are kept out by a hidden field, a minimum time
// on the form, and limits per network (10 an hour, 30 a day) and overall (150 in 10 minutes).
// An application from an outreach email's "I'm interested" button carries the prospect's token
// (pt), which marks that prospect as interested. A referral from an outreach email ("Refer someone",
// via=outreach) is tagged with the prospect who referred (by pt, or for older emails without one,
// by the referrer's email): referrer.via = {kind:"outreach", prospect_id, prospect_name}, and the
// prospect's card lists who they referred (prospects.data.referrals).
// A link shared by a recruiter carries their code (?r=<profiles.ref_code>, sent here as `ref`):
// the application goes straight to that person as their candidate (assigned, not left in the
// Inbox). With no job (someone sending their CV to join the Active file) the candidate is filed
// on the Active file. Referrals still wait in the Inbox for "I'm interested", tagged with whose
// link it was.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Shared-post platforms (the job's Share window adds ?utm_source=<platform>) count as their own source.
const SOURCES = ["career_page", "outreach", "linkedin", "indeed", "google_jobs", "facebook", "whatsapp", "x", "telegram", "email", "instagram", "referral", "manual"];
const CV_TYPES: Record<string, string> = {
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const MAX_CV = 8 * 1024 * 1024;
async function sha256(t: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json().catch(() => ({}));

    // Honeypot: a real browser/candidate never fills this hidden field; a bot filling
    // every input on the form will. Silently pretend success so bots don't learn to skip it.
    if (body.website || body.company_website) return json({ ok: true });
    // Sent faster than a person could fill in the form (the page reports how long it was open): a bot.
    const ft = Number(body.ft);
    if (Number.isFinite(ft) && ft >= 0 && ft < 2500) return json({ ok: true });

    // Limits per network (a hashed IP address, never the address itself) and overall, so a bot
    // rotating email addresses still can't flood the Inbox or send referral emails in bulk.
    const ip = (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
    const ipHash = ip ? await sha256(ip + "|" + (Deno.env.get("SUPABASE_URL") || "")) : null;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    if (ipHash) {
      const [{ count: lastHour }, { count: lastDay }] = await Promise.all([
        admin.from("applications").select("id", { count: "exact", head: true }).eq("ip_hash", ipHash).gte("created_at", ago(3600e3)),
        admin.from("applications").select("id", { count: "exact", head: true }).eq("ip_hash", ipHash).gte("created_at", ago(864e5)),
      ]);
      if ((lastHour || 0) >= 10 || (lastDay || 0) >= 30) return json({ error: "We've received a lot of submissions from your network. Please try again later." }, 429);
    }
    const { count: allRecent } = await admin.from("applications").select("id", { count: "exact", head: true }).gte("created_at", ago(600e3));
    if ((allRecent || 0) >= 150) return json({ error: "We're receiving a lot of applications right now. Please try again in a few minutes." }, 429);

    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").trim();
    const roleTitle = String(body.role_title || "").trim();
    const source = SOURCES.includes(body.source) ? body.source : "career_page";
    const jobId = body.job_id ? String(body.job_id) : null;
    const linkSlug = body.link_slug ? String(body.link_slug).trim() : null;
    const linkedinTyped = String(body.linkedin || "").trim();
    const linkedinRaw = /^[a-z][a-z0-9+.-]*:/i.test(linkedinTyped) ? linkedinTyped : "https://" + linkedinTyped.replace(/^\/+/, "");
    // Only a real https LinkedIn address: anything else (a "javascript:" link, another site) is dropped.
    const linkedin = linkedinTyped && /^https?:\/\/([a-z0-9-]+\.)*linkedin\.com\//i.test(linkedinRaw) && !/[\s<>"]/.test(linkedinRaw) ? linkedinRaw.slice(0, 300) : null;
    // Whose link they came through.
    const refCode = String(body.ref || "").trim();
    let viaRec: { id: string; full_name: string | null } | null = null;
    if (/^[a-z0-9]{6,16}$/i.test(refCode)) {
      const { data: p } = await admin.from("profiles").select("id,full_name,status,role").eq("ref_code", refCode.toLowerCase()).maybeSingle();
      if (p && p.status === "Active" && ["recruiter", "recops", "admin"].includes(p.role)) viaRec = { id: p.id, full_name: p.full_name };
    }

    // Referrals: someone recommending a friend from the apply page. The friend is the applicant;
    // who referred them is kept with the application ({name, email, note}).
    let referrer: { name: string; email: string; note: string; via?: { kind: string; prospect_id: string | null; prospect_name: string | null } } | null = null;
    const pt = String(body.pt || "").trim();
    const ptOk = /^[A-Za-z0-9_-]{8,64}$/.test(pt);
    let referringProspect: { id: string; full_name: string | null; data: any } | null = null;
    if (source === "referral" && body.referrer && typeof body.referrer === "object") {
      const rn = String(body.referrer.name || "").trim().slice(0, 200), re = String(body.referrer.email || "").trim().toLowerCase().slice(0, 320);
      if (!rn) return json({ error: "Enter your name" }, 400);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(re)) return json({ error: "Enter a valid email for yourself" }, 400);
      if (re === email) return json({ error: "Use your friend's email address, not your own" }, 400);
      referrer = { name: rn, email: re, note: String(body.referrer.note || "").trim().slice(0, 1000) };
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { count: byReferrer } = await admin.from("applications").select("id", { count: "exact", head: true }).eq("referrer->>email", re).gte("created_at", since);
      if ((byReferrer || 0) >= 10) return json({ error: "You've already sent several referrals today. Please try again tomorrow." }, 429);
      if (body.via === "outreach" || ptOk) {
        if (ptOk) referringProspect = (await admin.from("prospects").select("id,full_name,data").eq("unsub_token", pt).maybeSingle()).data;
        if (!referringProspect) {
          const rePattern = re.replace(/[\\%_]/g, (c) => "\\" + c);
          referringProspect = (await admin.from("prospects").select("id,full_name,data").ilike("email", rePattern).not("contacted_at", "is", null).order("contacted_at", { ascending: false }).limit(1).maybeSingle()).data;
        }
        referrer.via = { kind: "outreach", prospect_id: referringProspect?.id || null, prospect_name: referringProspect?.full_name || null };
      }
    }

    if (!name || name.length > 200) return json({ error: "Enter a valid name" }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 320) return json({ error: "Enter a valid email" }, 400);
    if (phone.length > 40 || roleTitle.length > 200) return json({ error: "Some details are too long" }, 400);
    // ilike treats % and _ as wildcards; escape them so "a_b@x.com" only matches itself.
    const emailPattern = email.replace(/[\\%_]/g, (c) => "\\" + c);

    // CV (optional here; the apply page always sends one).
    let cv: { bytes: Uint8Array; name: string; type: string } | null = null;
    if (body.cv && typeof body.cv === "object") {
      const cvName = String(body.cv.name || "CV").replace(/[\\/\u0000-\u001f]/g, "").trim().slice(0, 120) || "CV";
      const ext = (cvName.split(".").pop() || "").toLowerCase();
      const type = CV_TYPES[ext];
      if (!type) return json({ error: "Upload your CV as a PDF or Word document" }, 400);
      let bytes: Uint8Array;
      try { bytes = Uint8Array.from(atob(String(body.cv.data || "")), (c) => c.charCodeAt(0)); } catch { return json({ error: "Your CV didn't upload properly. Please try again." }, 400); }
      if (bytes.length < 100) return json({ error: "That CV file looks empty" }, 400);
      if (bytes.length > MAX_CV) return json({ error: "Your CV can be up to 8 MB" }, 400);
      cv = { bytes, name: cvName, type };
    }

    // Rate limit: the same address can't flood the Inbox (5 applications a day across all roles).
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: recent } = await admin.from("applications").select("id", { count: "exact", head: true }).ilike("email", emailPattern).gte("created_at", dayAgo);
    if ((recent || 0) >= 5) return json({ error: "We've already received several applications from this email today. Please try again tomorrow." }, 429);

    // Resolve the job either by id or by its public link_slug (what a job page URL carries).
    let resolvedJobId: string | null = null;
    let resolvedRoleTitle = roleTitle;
    let questions: string[] = [];
    let slug: string | null = null;
    if (jobId || linkSlug) {
      const q = admin.from("jobs").select("id,role_title,status,screening_questions,link_slug").limit(1);
      const { data: job } = jobId ? await q.eq("id", jobId).single() : await q.eq("link_slug", linkSlug).single();
      if (!job) return json({ error: "That role could not be found" }, 404);
      if (job.status === "Closed") return json({ error: "This role is no longer accepting applications" }, 400);
      if (job.status === "On hold") return json({ error: "This role is paused and isn't taking applications right now. Please check back soon." }, 400);
      resolvedJobId = job.id;
      resolvedRoleTitle = job.role_title;
      slug = job.link_slug || null;
      questions = Array.isArray(job.screening_questions) ? job.screening_questions.map(String) : [];
    }
    // Send us your CV (no job): what they're looking for comes from the "Help us match you" form
    // that opens right after; until then the application reads "Active file".
    if (!resolvedRoleTitle && !jobId && !linkSlug) resolvedRoleTitle = "Active file";
    if (!resolvedRoleTitle) return json({ error: "Missing role" }, 400);
    // Answers to the job's own screening questions, kept as {q, a} so they survive later edits.
    const given = Array.isArray(body.answers) ? body.answers : [];
    const answers = questions.map((q, i) => ({ q, a: String(given[i] ?? "").trim().slice(0, 3000) })).filter((x) => x.a);
    // Remote, hybrid or on-site: every setup they'd accept (copied to their candidate profile).
    const WS = ["remote", "hybrid", "onsite"];
    const wsGiven = (Array.isArray(body.work_setup) ? body.work_setup : []).map((x: unknown) => String(x || "").toLowerCase().replace(/[-\s]/g, ""));
    const work_setup = WS.filter((x) => wsGiven.includes(x));

    // Dedupe: the same person applying twice to the same role (double form submit, a
    // platform resending the same lead) should not create a second Inbox row. The one exception:
    // someone who was referred and now applies themselves fills in the referral's row (their
    // CV, phone, answers), keeping who referred them.
    let data: { id: string; referral_token?: string | null; prefs_token?: string | null } | null = null;
    let existingRow = false;
    if (resolvedJobId) {
      const { data: existing } = await admin.from("applications").select("id,source,status,resume_path").eq("job_id", resolvedJobId).ilike("email", emailPattern).limit(1);
      const ex = existing && existing[0];
      if (ex) {
        if (!(ex.source === "referral" && !referrer && ex.status === "new")) return json({ ok: true, duplicate: true });
        await admin.from("applications").update({ name, phone: phone || undefined, linkedin: linkedin || undefined, ...(answers.length ? { answers } : {}), ...(work_setup.length ? { work_setup } : {}) }).eq("id", ex.id);
        // Applying themselves is the clearest "I'm interested".
        await admin.from("applications").update({ interest_at: new Date().toISOString() }).eq("id", ex.id).is("interest_at", null);
        data = { id: ex.id }; existingRow = true;
      }
    }

    if (!data) {
      const { data: row, error } = await admin.from("applications").insert({
        name,
        email: email || null,
        phone: phone || null,
        role_title: resolvedRoleTitle,
        source,
        job_id: resolvedJobId,
        linkedin,
        answers,
        ...(work_setup.length && !referrer ? { work_setup } : {}),
        referrer,
        referral_token: referrer ? newReferralToken() : null,
        via_recruiter: viaRec?.id || null,
        ip_hash: ipHash,
        status: "new",
      }).select("id,referral_token,prefs_token").single();
      if (error) return json({ error: error.message }, 500);
      data = row;
    }
    const appId = data!.id;
    if (cv) {
      const safe = cv.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(-80) || "CV";
      const path = `applications/${appId}/${Date.now()}-${safe}`;
      const { error: upErr } = await admin.storage.from("resumes").upload(path, cv.bytes, { contentType: cv.type, upsert: false });
      if (upErr) console.error("cv upload", appId, upErr.message);
      else await admin.from("applications").update({ resume_path: path, resume_name: cv.name }).eq("id", appId);
    }

    // Through a recruiter's own link: theirs straight away (referrals wait for "I'm interested").
    let assignedCandidate: string | null = null;
    if (viaRec && !referrer && !existingRow) {
      try {
        const { data: fresh } = await admin.from("applications").select("*").eq("id", appId).single();
        if (fresh && fresh.status === "new") {
          const r = await assignApplication(admin, fresh, viaRec, { id: viaRec.id, name: viaRec.full_name || "their recruiter", viaLink: true });
          assignedCandidate = r?.candidateId || null;
          await admin.rpc("push_update", { p_user: viaRec.id, p_kind: "event", p_title: name + (resolvedJobId ? " applied for " + resolvedRoleTitle : " joined the Active file") + " through your link",
            p_body: resolvedJobId ? "They're your candidate now, on the role, and the AI screening has started." : "They're your candidate now, on the Active file.", p_link: { page: "candidates", candidateId: r.candidateId }, p_dedupe: "applink:" + appId, p_covered: false, p_actor: null });
        }
      } catch (e) { console.error("auto-assign", appId, String((e as Error)?.message || e)); }
    }

    // No recruiter's link: the agency's admin (the owner, else the longest-serving admin) takes it
    // straight away, so they're on file with a candidate page from the start. Rec Ops can hand them
    // to a recruiter later; the email doesn't name the admin (received.ts).
    if (!viaRec && !referrer && !existingRow) {
      try {
        const { data: admins } = await admin.from("profiles").select("id,full_name,is_owner,created_at").eq("role", "admin").eq("status", "Active").order("created_at", { ascending: true });
        const adm = (admins || []).find((p: any) => p.is_owner) || (admins || [])[0];
        const { data: fresh } = await admin.from("applications").select("*").eq("id", appId).single();
        if (adm && fresh && fresh.status === "new") {
          const r = await assignApplication(admin, fresh, adm, { id: adm.id, name: "ProNext (no recruiter link)" });
          assignedCandidate = r?.candidateId || null;
          await admin.rpc("push_update", { p_user: adm.id, p_kind: "event", p_title: name + (resolvedJobId ? " applied for " + resolvedRoleTitle : " joined the Active file"),
            p_body: "No recruiter's link, so they're assigned to you. Give them to a recruiter from their profile if you like.", p_link: { page: "candidates", candidateId: r.candidateId },
            p_dedupe: "appadmin:" + appId, p_covered: false, p_actor: null });
        }
      } catch (e) { console.error("auto-assign to admin", appId, String((e as Error)?.message || e)); }
    }

    // Outreach "Refer someone": the prospect's card shows who they referred.
    if (referringProspect) {
      const list = Array.isArray(referringProspect.data?.referrals) ? referringProspect.data.referrals : [];
      const entry = { name, application_id: appId, role: resolvedRoleTitle, at: new Date().toISOString() };
      await admin.from("prospects").update({ data: { ...(referringProspect.data || {}), referrals: [...list.filter((x: any) => x?.application_id !== appId), entry].slice(-20) } }).eq("id", referringProspect.id);
    }

    // Outreach "I'm interested": that prospect is now interested.
    if (source === "outreach" && ptOk) {
      await admin.from("prospects").update({ status: "interested" }).eq("unsub_token", pt).in("status", ["found", "approved", "queued", "contacted"]);
    }

    // Referral: let the person know who referred them and ask if they're interested.
    if (referrer && data?.referral_token) {
      try {
        const b = await loadBrand(admin);
        const m = referralEmail(b, { name, referrer: referrer.name, role: resolvedRoleTitle, slug, token: data.referral_token });
        const sent = await sendBrevo(b, { email, name }, m.subject, m.html);
        if (!sent) console.error("referral email not sent", appId);
      } catch (e) { console.error("referral email", appId, String((e as Error)?.message || e)); }
    }

    // "We've received your application" (received.ts), with their recruiter and candidate page when
    // they're on file. Not for referrals (they get the referral email) or a repeat of the same one.
    if (!referrer && !existingRow) {
      try {
        const b = await loadBrand(admin);
        const r = await sendReceived(admin, b, { email, name, role: resolvedRoleTitle || null, candidateId: assignedCandidate });
        if (!r.sent && !r.skipped) console.error("received email not sent", appId);
      } catch (e) { console.error("received email", appId, String((e as Error)?.message || e)); }
    }

    // The Send-us-your-CV page uses id + prefsToken to save the "Help us match you" answers.
    return json({ ok: true, id: appId, ...(!resolvedJobId && !referrer && data?.prefs_token ? { prefsToken: data.prefs_token } : {}) });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
