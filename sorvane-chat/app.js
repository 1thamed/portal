import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const CHANNELS = [
  { id: "general", desc: "Team-wide announcements and day-to-day chat." },
  { id: "software", desc: "Software work: tasks, code reviews and questions." },
  { id: "admin", desc: "Paperwork, agreements, funding and scheduling." },
];
const PAGE = 300; // messages loaded per channel

const $ = (id) => document.getElementById(id);
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

let me = null;            // auth user
let names = {};           // user_id -> display name
let msgs = {};            // channel -> [messages]
let cur = CHANNELS.some((c) => c.id === location.hash.slice(1)) ? location.hash.slice(1) : "general";
let live = null;
const seen = load("sv-seen", {});

function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }

/* ---------- screens ---------- */
function show(screen) {
  $("boot").hidden = true;
  $("auth").hidden = screen !== "auth";
  $("app").hidden = screen !== "app";
}
function authForm(which, lead) {
  for (const f of ["signin-form", "code-form", "setup-form"]) $(f).hidden = f !== which;
  if (lead) $("auth-lead").textContent = lead;
  authMsg("");
  show("auth");
}
function authMsg(t, ok = false) { $("auth-msg").textContent = t; $("auth-msg").classList.toggle("ok", ok); }
const START = "Enter the email you were invited with and we'll send you a sign-in code.";

/* ---------- sign in with an emailed one-time code ---------- */
let pendingEmail = "";
async function sendCode(email) {
  // shouldCreateUser: false means only people you've already invited can get a code.
  const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
  if (error) {
    const m = error.message || "";
    if (/rate|seconds/i.test(m)) return authMsg("Too many codes requested. Wait a minute and try again."), false;
    // Don't reveal whether an email is on the team.
    if (!/signups not allowed|not found|otp_disabled/i.test(m)) return authMsg(m), false;
  }
  return true;
}

$("signin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("si-email").value.trim().toLowerCase();
  $("si-btn").disabled = true; authMsg("Sending…", true);
  const ok = await sendCode(email);
  $("si-btn").disabled = false;
  if (!ok) return;
  pendingEmail = email; $("cd-code").value = "";
  authForm("code-form", `If ${email} is on the team, a code is on its way. Check your inbox (and spam).`);
  $("cd-code").focus();
});

$("code-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("cd-btn").disabled = true; authMsg("Checking…", true);
  const { error } = await sb.auth.verifyOtp({ email: pendingEmail, token: $("cd-code").value.trim(), type: "email" });
  $("cd-btn").disabled = false;
  if (error) authMsg("That code is wrong or has expired. Check it, or send a new one.");
});

$("resend").addEventListener("click", async () => { if (await sendCode(pendingEmail)) authMsg("New code sent.", true); });
$("back").addEventListener("click", () => authForm("signin-form", START));

$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("su-name").value.trim();
  if (!name) return;
  const { error } = await sb.from("profiles").upsert({ id: me.id, display_name: name });
  if (error) return authMsg("Couldn't save your name: " + error.message);
  history.replaceState(null, "", location.pathname + "#" + cur);
  enterChat();
});

$("signout").addEventListener("click", async () => { await sb.auth.signOut(); });

sb.auth.onAuthStateChange((event, session) => {
  // Run outside the callback so Supabase calls inside don't deadlock.
  setTimeout(() => handleAuth(event, session), 0);
});

async function handleAuth(event, session) {
  if (!session) {
    me = null; stopLive();
    return authForm("signin-form", START);
  }
  if (me && me.id === session.user.id && !$("app").hidden) { me = session.user; return; }
  me = session.user;
  const { data: prof, error } = await sb.from("profiles").select("display_name").eq("id", me.id).maybeSingle();
  if (error) return authForm("signin-form", "Couldn't load your account. Try again shortly.");
  if (!prof) return authForm("setup-form", "Welcome to Sorvane. What should the team call you?");
  if (location.hash.includes("access_token")) history.replaceState(null, "", location.pathname + "#" + cur);
  enterChat();
}

/* ---------- chat ---------- */
async function enterChat() {
  show("app");
  const { data: profs } = await sb.from("profiles").select("id, display_name");
  for (const p of profs || []) names[p.id] = p.display_name;
  $("who").textContent = names[me.id] || me.email;
  avatar(me.id, names[me.id] || me.email, $("me-av"));
  renderChannels();
  await openChannel(cur);
  startLive();
}

function startLive() {
  stopLive();
  live = sb.channel("messages-live")
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, async ({ new: m }) => {
      if (!names[m.user_id]) {
        const { data } = await sb.from("profiles").select("id, display_name").eq("id", m.user_id).maybeSingle();
        if (data) names[data.id] = data.display_name;
      }
      const list = msgs[m.channel];
      if (list && !list.some((x) => x.id === m.id)) list.push(m);
      if (m.channel === cur) { renderLog(true); markSeen(); }
      else { unread[m.channel] = true; renderChannels(); }
    })
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "messages" }, ({ old }) => {
      for (const ch in msgs) msgs[ch] = msgs[ch].filter((x) => x.id !== old.id);
      renderLog();
    })
    .subscribe((s) => {
      $("status").textContent = s === "CHANNEL_ERROR" || s === "TIMED_OUT" ? "Live updates paused. Reload the page if new messages don't appear." : "";
    });
}
function stopLive() { if (live) { sb.removeChannel(live); live = null; } }

const unread = {};
function renderChannels() {
  const box = $("chs"); box.innerHTML = "";
  for (const c of CHANNELS) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ch" + (unread[c.id] && c.id !== cur ? " unread" : "");
    b.setAttribute("aria-current", c.id === cur);
    const h = document.createElement("span"); h.className = "hash"; h.textContent = "#";
    const n = document.createElement("span"); n.textContent = c.id;
    const d = document.createElement("span"); d.className = "dot";
    b.append(h, n, d);
    b.addEventListener("click", () => openChannel(c.id));
    box.append(b);
  }
}

async function openChannel(id) {
  cur = id; unread[id] = false;
  history.replaceState(null, "", location.pathname + "#" + id);
  const c = CHANNELS.find((x) => x.id === id);
  $("title").textContent = "# " + c.id; $("desc").textContent = c.desc;
  $("box").placeholder = "Message #" + c.id;
  renderChannels();
  $("box").value = load("sv-draft-" + id, ""); fit(); $("send").disabled = !$("box").value.trim();
  if (!msgs[id]) {
    $("log").innerHTML = '<p class="empty">Loading messages…</p>';
    const { data, error } = await sb.from("messages").select("id, channel, user_id, body, created_at")
      .eq("channel", id).order("created_at", { ascending: false }).limit(PAGE);
    if (error) { $("log").innerHTML = ""; $("status").textContent = "Couldn't load messages: " + error.message; return; }
    msgs[id] = (data || []).reverse();
  }
  renderLog(true); markSeen();
}

function markSeen() { const l = msgs[cur]; if (l?.length) { seen[cur] = l[l.length - 1].id; save("sv-seen", seen); } }

const fmtT = (s) => new Date(s).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function fmtD(s) {
  const d = new Date(s), t = new Date(), y = new Date(); y.setDate(t.getDate() - 1);
  if (d.toDateString() === t.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

const TONES = ["#0b0b0c", "#2c2c2e", "#48484a", "#636366", "#3a3a3c", "#1c1c1e"];
function initials(n) { return (n || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join(""); }
function avatar(uid, name, el) {
  let h = 0; for (const c of uid || "") h = (h * 31 + c.charCodeAt(0)) >>> 0;
  el.className = "av"; el.style.background = TONES[h % TONES.length]; el.textContent = initials(name);
  return el;
}
const nameOf = (uid) => (uid === me.id ? (names[uid] || "You") : (names[uid] || "Someone"));

function renderLog(stick = false) {
  const log = $("log");
  const list = msgs[cur] || [];
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.innerHTML = "";
  if (!list.length) {
    const p = document.createElement("p"); p.className = "empty";
    p.textContent = `This is the start of #${cur}. Say hello.`;
    return log.append(p);
  }
  let lastDay = "", prev = null;
  for (const m of list) {
    const day = fmtD(m.created_at);
    if (day !== lastDay) { const d = document.createElement("div"); d.className = "day"; d.textContent = day; log.append(d); lastDay = day; prev = null; }
    const row = document.createElement("div"); row.className = "m";
    const cont = prev && prev.user_id === m.user_id && new Date(m.created_at) - new Date(prev.created_at) < 5 * 60e3;
    if (cont) {
      row.classList.add("cont");
      const ct = document.createElement("span"); ct.className = "ctime"; ct.textContent = fmtT(m.created_at); row.append(ct);
    } else {
      row.append(avatar(m.user_id, nameOf(m.user_id), document.createElement("span")));
      const meta = document.createElement("div"); meta.className = "meta";
      const by = document.createElement("span"); by.className = "by"; by.textContent = nameOf(m.user_id);
      const t = document.createElement("time"); t.textContent = fmtT(m.created_at); t.dateTime = m.created_at;
      meta.append(by, t);
      const wrap = document.createElement("div"); wrap.append(meta);
      const tx = document.createElement("div"); tx.className = "tx"; tx.textContent = m.body; wrap.append(tx);
      row.append(wrap);
    }
    if (cont) { const tx = document.createElement("div"); tx.className = "tx"; tx.textContent = m.body; row.append(tx); }
    if (m.user_id === me.id) {
      const x = document.createElement("button"); x.type = "button"; x.className = "del"; x.textContent = "Delete";
      x.addEventListener("click", () => del(m, x)); row.append(x);
    }
    log.append(row); prev = m;
  }
  if (stick || atBottom) log.scrollTop = log.scrollHeight;
}

async function del(m, btn) {
  if (btn.dataset.sure !== "1") {
    btn.dataset.sure = "1"; btn.textContent = "Confirm delete";
    setTimeout(() => { btn.dataset.sure = ""; btn.textContent = "Delete"; }, 4000);
    return;
  }
  const { error } = await sb.from("messages").delete().eq("id", m.id);
  if (error) return ($("status").textContent = "Couldn't delete: " + error.message);
  msgs[cur] = msgs[cur].filter((x) => x.id !== m.id); renderLog();
}

let sending = false;
async function post() {
  const box = $("box"), body = box.value.trim();
  if (!body || sending) return;
  if (body.length > 4000) return ($("status").textContent = "That message is too long (4,000 characters max).");
  sending = true; $("send").disabled = true; $("status").textContent = "";
  const { data, error } = await sb.from("messages").insert({ channel: cur, body }).select().single();
  sending = false;
  if (error) { $("status").textContent = "Message not sent: " + error.message; $("send").disabled = false; return; }
  box.value = ""; fit(); try { localStorage.removeItem("sv-draft-" + cur); } catch {}
  const list = msgs[cur]; if (list && !list.some((x) => x.id === data.id)) list.push(data);
  renderLog(true); markSeen();
}
function fit() { const b = $("box"); b.style.height = "auto"; b.style.height = Math.min(b.scrollHeight, 180) + "px"; }

$("form").addEventListener("submit", (e) => { e.preventDefault(); post(); });
$("box").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); post(); } });
$("box").addEventListener("input", () => { fit(); $("send").disabled = !$("box").value.trim(); save("sv-draft-" + cur, $("box").value); });

if (SUPABASE_URL.includes("YOUR-PROJECT-ID")) {
  authForm("signin-form", "Setup needed: add your Supabase URL and key to config.js (see README).");
}
