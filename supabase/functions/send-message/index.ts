import { AI_PAUSED, aiDownFrom, logAiUsage, noteAiHealth } from "../sourcing/ai.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { MFA_ERROR, passesTwoFactor } from "./mfa.ts";
import { Brand, button, ccList, emailShell, esc, loadBrand, sendBrevo } from "./brand.ts";

// Recruiter -> candidate emails, branded with the agency name from Agency settings.
//   invite   once a candidate is connected to a recruiter on a role (a routed role waiting for them
//            gets "A new role for you" with a link that opens the job description on their page)
//   route_reminders  (ops token, hourly) reminders for routed roles they haven't answered
//   reply    a recruiter's message on a role's thread (also emailed)
//   The candidate's recruiter is copied in (cc) on the invite and rejection emails.
//   draft_reject / preview_reject / reject
//            recording why a candidate was rejected (by the client, or by us before they were
//            put forward) and telling the candidate why, by email and on their candidate page.
// The candidate's side of messaging lives in SQL functions (candidate_portal etc.).

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
// What candidates see as the employer: never the employer of a client-lead role (a pitch to an
// employer the candidate hasn't been told about).
const cl = (j: any) => (j?.lead_role ? "" : String(j?.client || ""));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// The candidate's page (?c=<token>) is served by the same app as the dashboard.
const PORTAL_BASE = Deno.env.get("PORTAL_BASE_URL") || "https://recruitment.pronextglobal.com";

export const REJECT_REASONS: Record<string, string> = {
  experience: "Not enough experience",
  skill: "Missing a must-have skill",
  salary: "Salary expectation",
  location: "Location / work authorisation",
  notice: "Notice period",
  other_candidate: "Client chose another candidate",
  role_closed: "Role filled or paused",
  interview: "Interview performance",
  other: "Other",
};

// What the candidate reads if nobody writes anything more specific.
function defaultReasonText(reason: string, kind: string) {
  const who = kind === "client" ? "the client" : "we";
  switch (reason) {
    case "experience": return `For this role ${who} needed someone with more experience at this level.`;
    case "skill": return `This role needs a specific skill or background that ${who === "we" ? "we" : "they"} couldn't see strongly enough in your profile.`;
    case "salary": return "Your salary expectations and the budget for this role were too far apart.";
    case "location": return "The role's location or work authorisation requirements didn't match your situation.";
    case "notice": return "The client needs someone who can start sooner than your notice period allows.";
    case "other_candidate": return "The client chose to move forward with another candidate whose background was a closer match.";
    case "role_closed": return "The role has been filled or put on hold, so it isn't moving forward right now.";
    case "interview": return "After the interview, the client felt another candidate was a closer fit for what they need.";
    default: return `${kind === "client" ? "The client" : "We"} decided this role isn't the right match at this time.`;
  }
}

// A short card about the role for a routed candidate: where, type, pay (the same facts the public job page
// shows) and the opening lines of the description, so they know what it is before they click.
function roleCard(job: any) {
  if (!job) return "";
  const money = (n: unknown, cur: string) => { const v = Number(n); if (!isFinite(v) || !v) return ""; try { return new Intl.NumberFormat("en-US", { style: "currency", currency: cur || "USD", maximumFractionDigits: 0 }).format(v); } catch { return v.toLocaleString() + " " + (cur || ""); } };
  const per: Record<string, string> = { Yearly: "a year", Monthly: "a month", Weekly: "a week", Daily: "a day", Hourly: "an hour" };
  const range = [money(job.min_pay, job.currency), money(job.max_pay, job.currency)].filter(Boolean);
  const pay = job.commission_only ? "Commission only" : range.length ? (range.length === 2 && range[0] === range[1] ? range[0] : range.join(" – ")) + (per[job.salary_period] ? " " + per[job.salary_period] : "") : "";
  const where = [job.work_setup, [job.location, job.country].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
  const rows = [["Where", where], ["Type", job.employment_type || ""], ["Pay", pay]].filter((r) => r[1]);
  // The first paragraph of the description, cut at a sentence end near 320 characters.
  let intro = String(job.description || "").split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  if (intro.length > 320) { const cutAt = intro.slice(0, 320).lastIndexOf(". "); intro = (cutAt > 120 ? intro.slice(0, cutAt + 1) : intro.slice(0, 317).trimEnd() + "…"); }
  if (!rows.length && !intro) return "";
  return `<div style="margin-top:16px;padding:16px 18px;background:#F3EFE7;border-radius:12px;">
    ${rows.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;">${rows.map(([k, v]) => `<tr><td style="color:#56605A;padding:2px 14px 2px 0;vertical-align:top;">${k}</td><td style="color:#14201B;padding:2px 0;font-weight:600;">${esc(v)}</td></tr>`).join("")}</table>` : ""}
    ${intro ? `<div style="font-size:14px;line-height:1.6;color:#14201B;${rows.length ? "margin-top:10px;" : ""}">${esc(intro)}</div>` : ""}
  </div>`;
}

// What the candidate does next for a routed role: answer its questions (that's how they apply), or just apply.
function routedNext(link: any) {
  const f = link?.ai?.followups;
  const n = f && f.state === "sent" && Array.isArray(f.questions) ? f.questions.length : 0;
  return n ? `Read the full job description, then answer ${n === 1 ? "one quick question" : n + " quick questions"} to apply.` : "Read the full job description and apply in one tap.";
}

// Reminders for routed roles nobody has answered (pg_cron "harbor-route-reminders", hourly, ops token):
// the first 24 hours after routing, the second 3 days after the first, then never again. Only while the
// role is still open, the candidate hasn't answered, and they haven't unsubscribed.
async function routeReminders(admin: any) {
  const brand = await loadBrand(admin);
  const now = Date.now();
  const { data: rows } = await admin.from("candidate_jobs")
    .select("id,candidate_id,job_id,ai,created_at,route_reminders,route_reminded_at,candidate_response")
    .eq("candidate_response", "pending").lt("route_reminders", 2)
    .lt("created_at", new Date(now - 24 * 3600e3).toISOString()).gt("created_at", new Date(now - 30 * 864e5).toISOString()).limit(50);
  const due = (rows || []).filter((r: any) => r.route_reminders === 0 || (r.route_reminded_at && now - new Date(r.route_reminded_at).getTime() >= 3 * 864e5));
  const out: any[] = [];
  for (const l of due.slice(0, 20)) {
    // Claim it first so two runs can't both send.
    const { data: claimed } = await admin.from("candidate_jobs").update({ route_reminders: l.route_reminders + 1, route_reminded_at: new Date().toISOString() })
      .eq("id", l.id).eq("route_reminders", l.route_reminders).eq("candidate_response", "pending").select("id");
    if (!claimed?.length) continue;
    const { data: cand } = await admin.from("candidates").select("id,name,email,portal_token,email_opt_out").eq("id", l.candidate_id).maybeSingle();
    const { data: job } = await admin.from("jobs").select("role_title,client,lead_role,status,location,country,work_setup,employment_type,min_pay,max_pay,currency,salary_period,commission_only,description").eq("id", l.job_id).maybeSingle();
    if (!cand?.email || cand.email_opt_out || !job || job.status !== "Open") { out.push({ id: l.id, skipped: true }); continue; }
    const f = l.ai?.followups;
    const n = f && f.state === "sent" && Array.isArray(f.questions) ? f.questions.length : 0;
    const first = esc(String(cand.name || "there").split(" ")[0]);
    const portalUrl = `${PORTAL_BASE}/?c=${cand.portal_token}`;
    const last = l.route_reminders + 1 >= 2;
    const subject = n ? `You're ${n === 1 ? "one quick question" : n + " quick questions"} away from applying for ${job.role_title}` : `Still interested in ${job.role_title}?`;
    const html = emailShell(brand, subject,
      `<div style="font-size:20px;margin-bottom:8px;">Hi ${first},</div>
       <div style="font-size:15px;line-height:1.6;">We put you forward as a strong fit for the <b>${esc(job.role_title)}</b> role${cl(job) ? ` at <b>${esc(cl(job))}</b>` : ""}, and it's still open.</div>
       ${roleCard(job)}
       <div style="font-size:15px;line-height:1.6;margin-top:16px;">${n ? `Answer ${n === 1 ? "one quick question" : n + " quick questions"} and you've applied. It takes a couple of minutes.` : "Have a look and apply in one tap."}${last ? " This is the last reminder we'll send about this role." : ""}</div>
       ${button(brand, portalUrl + "&role=" + encodeURIComponent(l.id) + (n ? "&go=questions" : ""), n ? "Finish applying" : "See the role and apply")}`, undefined, portalUrl + "&unsub=1");
    const sent = await sendBrevo(brand, { email: cand.email, name: cand.name }, subject, html);
    await admin.from("candidate_timeline").insert({ candidate_id: cand.id, title: (sent ? "Reminder sent about " : "Reminder couldn't be sent about ") + job.role_title + (job.client ? ", " + job.client : ""), done: true });
    out.push({ id: l.id, sent, reminder: l.route_reminders + 1 });
  }
  return { ok: true, checked: (rows || []).length, due: due.length, done: out };
}

// Short opt-in question with Yes / No. Each opens the candidate page with that answer picked,
// where one click confirms it (mail scanners open links, so nothing is saved from the email).
function pitchYesNo(b: Brand, portalUrl: string) {
  const btn = (href: string, label: string, solid: boolean) =>
    `<a href="${esc(href)}" style="display:inline-block;margin:10px 8px 0 0;padding:10px 22px;border:1.5px solid ${b.color};${solid ? `background:${b.color};color:#ffffff;` : `color:${b.color};`}text-decoration:none;border-radius:10px;font-family:Arial,sans-serif;font-size:14px;font-weight:600;">${label}</a>`;
  return `<div style="margin-top:26px;padding:16px 18px;border:1px solid #E4DED2;border-radius:12px;background:#FAF8F3;">
    <div style="font-size:15px;line-height:1.6;">Would you like us to pitch your profile anonymously for future roles we think you might be a good fit for? We won't submit your full profile unless you show interest.</div>
    ${btn(portalUrl + "&pitch=yes", "Yes", true)}${btn(portalUrl + "&pitch=no", "No", false)}
  </div>`;
}

function rejectEmail(b: Brand, o: { name: string; role: string; company: string; kind: string; message: string; recruiter: string; portalUrl: string; askPitch?: boolean }) {
  const first = esc(String(o.name || "there").split(" ")[0]);
  const roleLine = o.company ? `the <b>${esc(o.role)}</b> role at <b>${esc(o.company)}</b>` : `the <b>${esc(o.role)}</b> role`;
  const decision = o.kind === "client"
    ? "After reviewing your profile, the client has decided not to move forward."
    : "After reviewing your profile against this role, we've decided not to put you forward for it.";
  const subject = `An update on ${o.role}${o.company ? " at " + o.company : ""}`;
  const html = emailShell(b, subject,
    `<div style="font-size:20px;margin-bottom:8px;">Hi ${first},</div>
     <div style="font-size:15px;line-height:1.6;">Thank you for your time and interest in ${roleLine}. ${decision}</div>
     <div style="margin-top:14px;padding:14px 16px;background:#F3EFE7;border-radius:10px;font-size:14px;line-height:1.55;"><div style="font-family:Arial,sans-serif;font-size:11px;letter-spacing:.06em;color:#56605A;margin-bottom:6px;">WHY</div>${esc(o.message).replace(/\n/g, "<br>")}</div>
     <div style="font-size:15px;line-height:1.6;margin-top:14px;">This decision is about this one role, not about you. Your profile stays active with us, and ${esc(o.recruiter || "your recruiter")} will reach out when a role that fits comes up.</div>
     ${button(b, o.portalUrl, "See roles that fit you")}
     ${o.askPitch ? pitchYesNo(b, o.portalUrl) : ""}`, undefined, o.portalUrl + "&unsub=1");
  return { subject, html };
}

// Like brand.ts sendBrevo, but keeps Brevo's message id so the email-status function can later
// find out whether the email was delivered or bounced (the chat's one / two ticks).
async function sendTracked(b: Brand, to: { email: string; name?: string }, subject: string, html: string, cc?: any[]): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  const key = Deno.env.get("BREVO_API_KEY"), senderEmail = Deno.env.get("BREVO_SENDER_EMAIL");
  if (!key || !senderEmail || !to.email) return { ok: false, error: "Email isn't set up" };
  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "api-key": key },
      body: JSON.stringify({ sender: { email: senderEmail, name: b.name }, to: [to], ...(ccList(to, cc).length ? { cc: ccList(to, cc) } : {}), subject, htmlContent: html }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { console.error("brevo send failed", res.status, JSON.stringify(j).slice(0, 300)); return { ok: false, error: String(j?.message || "Brevo refused the email (" + res.status + ")").slice(0, 300) }; }
    return { ok: true, messageId: j?.messageId ? String(j.messageId) : undefined };
  } catch (e) { return { ok: false, error: String((e as Error)?.message || e).slice(0, 300) }; }
}
// The candidate's recruiter, copied in on emails about the candidate's status (role invites and
// rejections), so they always know what the candidate was told. Only an active staff account.
async function recruiterCc(admin: any, cand: any) {
  if (!cand?.recruiter_id) return [];
  const { data: r } = await admin.from("profiles").select("email,full_name,status").eq("id", cand.recruiter_id).maybeSingle();
  return r?.email && r.status === "Active" ? [{ email: r.email, name: r.full_name || undefined }] : [];
}

// Email outcome stored on the chat message: 'sent' (waiting for Brevo's result) or 'not_sent'.
const emailFields = (r: { ok: boolean; messageId?: string; error?: string } | null, why?: string) => r && r.ok
  ? { email_status: "sent", email_message_id: r.messageId || null, email_status_at: new Date().toISOString(), email_error: null }
  : { email_status: "not_sent", email_status_at: new Date().toISOString(), email_error: (r && r.error) || why || "Not emailed" };

async function askClaude(system: string, text: string): Promise<string> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("AI isn't configured (ANTHROPIC_API_KEY)");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: Deno.env.get("ANTHROPIC_MODEL") || "claude-haiku-4-5-20251001", max_tokens: 600, temperature: 0.3, system, messages: [{ role: "user", content: text }] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const body = JSON.stringify(data).slice(0, 300);
    if (aiDownFrom(res.status, body)) { await noteAiHealth(true, body); throw new Error(AI_PAUSED); }
    throw new Error("AI request failed (" + res.status + ")");
  }
  noteAiHealth(false);
  await logAiUsage(data.usage, String(data.model || ""), "message_drafts");
  return (data.content || []).map((x: any) => x.text || "").join("").trim();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json();
    const { action, linkId } = body;

    // Scheduled reminders (ops token from the database; no staff login).
    if (action === "route_reminders") {
      const opsKey = req.headers.get("x-harbor-ops") || "";
      const { data: tok } = opsKey.length >= 32 ? await admin.from("ops_tokens").select("token").eq("token", opsKey).gt("expires_at", new Date().toISOString()).maybeSingle() : { data: null };
      if (!tok) return json({ error: "Invalid ops token" }, 403);
      return json(await routeReminders(admin));
    }

    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: caller } = await admin.auth.getUser(token);
    if (!caller?.user) return json({ error: "Not signed in" }, 401);
    if (!(await passesTwoFactor(token))) return json({ error: MFA_ERROR }, 403);
    const { data: me } = await admin.from("profiles").select("id,role,status,full_name").eq("id", caller.user.id).single();
    if (!me || me.status !== "Active") return json({ error: "Your account is not active" }, 403);
    const isStaff = me.role === "admin" || me.role === "recops";
    const brand = await loadBrand(admin);

    // The link (candidate + role) when there is one; rejecting can also be done without a role.
    let link: any = null;
    if (linkId) {
      const { data } = await admin.from("candidate_jobs").select("id,candidate_id,job_id,stage,candidate_response,ai").eq("id", linkId).maybeSingle();
      if (!data) return json({ error: "This role link could not be found" }, 404);
      link = data;
    } else if (action === "invite" || action === "reply") return json({ error: "linkId is required" }, 400);
    const candidateId = link ? link.candidate_id : String(body.candidateId || "");
    if (!candidateId) return json({ error: "candidateId is required" }, 400);
    const { data: cand } = await admin.from("candidates").select("id,name,email,recruiter_id,portal_token,status,pitch_consent,pitch_consent_at,email_opt_out").eq("id", candidateId).single();
    if (!cand) return json({ error: "Candidate not found" }, 404);
    const { data: job } = link ? await admin.from("jobs").select("role_title,client,lead_role,location,country,work_setup,employment_type,min_pay,max_pay,currency,salary_period,commission_only,description").eq("id", link.job_id).maybeSingle() : { data: null };
    if (!isStaff && cand.recruiter_id !== me.id) {
      const { data: jr } = link ? await admin.from("job_recruiters").select("recruiter_id").eq("job_id", link.job_id).eq("recruiter_id", me.id).maybeSingle() : { data: null };
      if (!jr) return json({ error: "You don't have access to this candidate" }, 403);
    }
    const roleLabel = job ? job.role_title + (cl(job) ? " at " + cl(job) : "") : "your role";
    const portalUrl = `${PORTAL_BASE}/?c=${cand.portal_token}`;
    const recruiterName = me.full_name || "your recruiter";
    const firstName = esc(String(cand.name || "there").split(" ")[0]);
    // Every candidate email carries an unsubscribe link; once they use it, ProNext stops emailing them.
    const unsubUrl = portalUrl + "&unsub=1";
    const optedOut = !!cand.email_opt_out;

    // First email when a recruiter registers a candidate for a role. It also asks the same Yes / No
    // pitching question as the rejection email, until they've answered it on their candidate page.
    if (action === "invite") {
      if (!cand.email) return json({ ok: true, skipped: "No email on file for this candidate" });
      if (optedOut) return json({ ok: true, sent: false, skipped: "This candidate unsubscribed from ProNext emails" });
      // The candidate's own recruiter (whoever added them may be Rec Ops or an Admin).
      const { data: rec } = cand.recruiter_id ? await admin.from("profiles").select("full_name,role").eq("id", cand.recruiter_id).maybeSingle() : { data: null };
      const recruiterName = String(rec?.full_name || me.full_name || "").trim() || "one of our recruiters";
      // Their candidate is with an admin (no recruiter yet): "our team", not the admin's name.
      const adminOwned = rec?.role === "admin";
      const roleHtml = job ? `the <b>${esc(job.role_title)}</b> role${cl(job) ? ` at <b>${esc(cl(job))}</b>` : ""}` : "the role";
      // Routed (put forward for a role by the team, waiting for them to accept): a "new role for you"
      // email asking them to look and accept, not "your application is under review".
      if (link?.candidate_response === "pending") {
        const subj = job ? `A new role for you: ${job.role_title}` : "A new role for you";
        const routedHtml = emailShell(brand, subj,
          `<div style="font-size:20px;margin-bottom:8px;">Hi ${firstName},</div>
           <div style="font-size:15px;line-height:1.6;">${adminOwned ? "We think" : `<b>${esc(recruiterName)}</b> thinks`} you'd be a strong fit for ${roleHtml} and would like to put you forward.</div>
           ${roleCard(job)}
           <div style="font-size:15px;line-height:1.6;margin-top:16px;">${routedNext(link)} Nothing is shared with the employer until you apply.</div>
           ${button(brand, portalUrl + "&role=" + encodeURIComponent(link.id), "See the role and apply")}
           <div style="font-size:13px;line-height:1.6;margin-top:12px;"><a href="${esc(portalUrl)}" style="color:${brand.color};">View your full profile</a> on your candidate page.</div>`, undefined, unsubUrl);
        const sentRouted = await sendBrevo(brand, { email: cand.email, name: cand.name }, subj, routedHtml, undefined, { cc: await recruiterCc(admin, cand) });
        return json({ ok: true, sent: sentRouted, kind: "routed" });
      }
      const subject = job ? `Your application for ${job.role_title} is under review` : "Your application is under review";
      const html = emailShell(brand, subject,
        `<div style="font-size:20px;margin-bottom:8px;">Hi ${firstName},</div>
         <div style="font-size:15px;line-height:1.6;">${adminOwned ? `Good news: your application for ${roleHtml} is now under review with our team.` : `Good news: you've been assigned a recruiter, <b>${esc(recruiterName)}</b>, for ${roleHtml}, and your application is now under review.`} Once a decision is made, you'll get another email updating you on its status.</div>
         <div style="font-size:15px;line-height:1.6;margin-top:12px;">Message ${adminOwned ? "us" : rec?.full_name || me.full_name ? esc(recruiterName.split(" ")[0]) : "your recruiter"} any time if you have questions or want to stay connected.</div>
         <div style="font-size:15px;line-height:1.6;margin-top:12px;">Your candidate page shows your full profile: your details, what you're looking for, the roles you're on and where each one stands.</div>
         ${button(brand, portalUrl, "View your full profile")}
         ${cand.pitch_consent || cand.pitch_consent_at ? "" : pitchYesNo(brand, portalUrl)}`, undefined, unsubUrl);
      const sent = await sendBrevo(brand, { email: cand.email, name: cand.name }, subject, html, undefined, { cc: await recruiterCc(admin, cand) });
      return json({ ok: true, sent });
    }

    if (action === "reply") {
      const text = String(body.body || "").trim().slice(0, 4000);
      // An attachment was uploaded first by the chat-file function, into this conversation's folder.
      const f = body.attachment && typeof body.attachment === "object" ? body.attachment : null;
      const file = f && typeof f.path === "string" && f.path.startsWith(linkId + "/") && !f.path.includes("..")
        ? { attachment_path: f.path, attachment_name: String(f.name || "file").slice(0, 120), attachment_type: String(f.type || "").slice(0, 120), attachment_size: Number(f.size) || null }
        : null;
      if (!text && !file) return json({ error: "Write a message first" }, 400);
      const { data: row, error } = await admin.from("candidate_job_messages")
        .insert({ link_id: linkId, sender: "recruiter", author_id: me.id, body: text, recruiter_read_at: new Date().toISOString(), ...(file || {}) })
        .select().single();
      if (error) return json({ error: error.message }, 400);
      let result: { ok: boolean; messageId?: string; error?: string } | null = null;
      let why = "";
      if (!cand.email) why = "No email address on file";
      else if (optedOut) why = "The candidate unsubscribed from emails";
      else {
        const preview = text.length > 160 ? text.slice(0, 160) + "…" : text;
        const voice = !!file && /^Voice message\b/.test(file.attachment_name);
        const what = file ? (voice ? (text ? "a message and a voice message" : "a voice message") : (text ? "a message and a file" : "a file")) : "a message";
        const html = emailShell(brand, "You have a message from your recruiter",
          `<div style="font-size:20px;margin-bottom:8px;">Hi ${firstName},</div>
           <div style="font-size:15px;line-height:1.6;">${esc(recruiterName)} sent you ${what} about <b>${esc(roleLabel)}</b>:</div>
           ${text ? `<div style="margin-top:14px;padding:14px 16px;background:#F3EFE7;border-radius:10px;font-size:14px;font-style:italic;line-height:1.5;">&ldquo;${esc(preview)}&rdquo;</div>` : ""}
           ${file ? `<div style="margin-top:10px;font-size:14px;line-height:1.5;">${voice ? "&#127908;" : "&#128206;"} ${esc(voice ? file.attachment_name.replace(/\.[a-z0-9]+$/i, "") : file.attachment_name)} <span style="color:#8A8578;">(${voice ? "listen to it" : "open it"} on your candidate page)</span></div>` : ""}
           ${button(brand, portalUrl, "Reply")}`, undefined, unsubUrl);
        result = await sendTracked(brand, { email: cand.email, name: cand.name }, "You have a message from your recruiter", html);
      }
      const ef = emailFields(result, why);
      await admin.from("candidate_job_messages").update(ef).eq("id", row.id);
      return json({ ok: true, message: { ...row, ...ef }, sent: !!result?.ok, unsubscribed: optedOut });
    }

    // ---- Rejection ----
    const kind = body.kind === "client" ? "client" : "internal";
    const reason = REJECT_REASONS[body.reason] ? String(body.reason) : "";
    const feedback = String(body.feedback || "").trim().slice(0, 3000);

    // A short, kind, specific explanation for the candidate, from the reason and the feedback.
    if (action === "draft_reject") {
      if (!reason) return json({ error: "Pick the main reason first" }, 400);
      if (!feedback) return json({ ok: true, message: defaultReasonText(reason, kind) });
      const system = "You write the 'why' paragraph of a rejection email from a recruitment agency to a candidate. 2 to 3 sentences, plain text, warm, honest and specific, " +
        "written to the candidate as 'you'. Explain the real reason using the feedback, and where the feedback names a genuine strength, mention it. Never include anything insulting, " +
        "anything about age, gender, race, religion, health, family, nationality or other personal characteristics, salary figures, or internal names. Don't apologise at length, " +
        "don't promise future roles, no greeting or sign-off. Reply with the paragraph only.";
      const who = kind === "client" ? "The client" : "The agency (before putting them forward)";
      let text = "";
      try { text = await askClaude(system, `Role: ${roleLabel}\nDecision by: ${who}\nMain reason: ${REJECT_REASONS[reason]}\nFeedback (internal notes, rewrite kindly; don't quote harsh wording):\n${feedback}`); }
      catch (e) { return json({ ok: true, message: defaultReasonText(reason, kind), aiUnavailable: String((e as Error)?.message || e).slice(0, 200) }); }
      return json({ ok: true, message: text.replace(/^["']|["']$/g, "").slice(0, 1200) });
    }

    if (action === "preview_reject") {
      const m = rejectEmail(brand, { name: cand.name, role: job?.role_title || "the role", company: cl(job), kind, message: String(body.message || defaultReasonText(reason || "other", kind)), recruiter: String(me.full_name || "").split(" ")[0], portalUrl, askPitch: !cand.pitch_consent });
      return json({ ok: true, subject: m.subject, html: m.html, to: cand.email || "", unsubscribed: optedOut });
    }

    if (action === "reject") {
      if (!reason) return json({ error: "Pick the main reason" }, 400);
      const message = String(body.message || "").trim().slice(0, 1500) || defaultReasonText(reason, kind);
      const notify = body.notify !== false;
      const now = new Date().toISOString();
      if (link) {
        await admin.from("candidate_jobs").update({ stage: "Rejected", outcome_at: now, reject_kind: kind, reject_reason: reason, reject_feedback: feedback || null, reject_message: notify ? message : null, rejected_at: now, rejected_by: me.id }).eq("id", link.id);
      }
      // Back to Active file (kept searchable) unless they're still live on another role.
      const { data: others } = await admin.from("candidate_jobs").select("id").eq("candidate_id", cand.id).neq("id", link?.id || "00000000-0000-0000-0000-000000000000")
        .in("stage", ["Submitted", "Interview", "Offer"]).neq("candidate_response", "declined").limit(1);
      if (!others?.length) await admin.from("candidates").update({ status: "Active file" }).eq("id", cand.id).not("status", "in", "(Placed,Hired)");
      const label = REJECT_REASONS[reason];
      await admin.from("candidate_timeline").insert({ candidate_id: cand.id, title: (kind === "client" ? "Rejected by the client" : "Rejected") + (job ? " for " + job.role_title + ", " + job.client : "") + ": " + label + (others?.length ? "" : " — moved to Active file"), done: true });
      let emailed = false;
      if (notify) {
        const { data: msgRow } = link ? await admin.from("candidate_job_messages").insert({ link_id: link.id, sender: "recruiter", author_id: me.id, body: (kind === "client" ? "The client has decided not to move forward with your profile for this role. " : "We've decided not to put you forward for this role. ") + message, recruiter_read_at: now }).select("id").single() : { data: null };
        let result: { ok: boolean; messageId?: string; error?: string } | null = null;
        if (cand.email && !optedOut) {
          const m = rejectEmail(brand, { name: cand.name, role: job?.role_title || "the role", company: cl(job), kind, message, recruiter: String(me.full_name || "").split(" ")[0], portalUrl, askPitch: !cand.pitch_consent });
          result = await sendTracked(brand, { email: cand.email, name: cand.name }, m.subject, m.html, await recruiterCc(admin, cand));
          emailed = result.ok;
        }
        if (msgRow) await admin.from("candidate_job_messages").update(emailFields(result, !cand.email ? "No email address on file" : "The candidate unsubscribed from emails")).eq("id", msgRow.id);
      }
      return json({ ok: true, emailed, unsubscribed: optedOut, movedToActiveFile: !others?.length });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
