import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const CHANNELS = [
  { id: "general", desc: "Team-wide announcements and day-to-day chat." },
  { id: "software", desc: "Software work: tasks, code reviews and questions." },
  { id: "admin", desc: "Paperwork, agreements, funding and scheduling." },
];
const PAGE = 300; // messages loaded per channel
const MAX_FILE = 25 * 1024 * 1024; // 25 MB per file
const BUCKET = "attachments";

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
  await loadMembers();
  $("who").textContent = names[me.id] || me.email;
  avatar(me.id, names[me.id] || me.email, $("me-av"));
  renderChannels();
  await openChannel(cur);
  startLive();
  renderBell();
  heartbeat();
}

function startLive() {
  stopLive();
  live = sb.channel("messages-live", { config: { broadcast: { self: false }, presence: { key: me.id } } })
    .on("presence", { event: "sync" }, () => {
      online = new Set(Object.keys(live.presenceState()));
      renderMembers();
    })
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (!payload || payload.uid === me.id) return;
      if (payload.stop) delete typers[payload.uid];
      else typers[payload.uid] = { ch: payload.ch, until: Date.now() + 4000 };
      renderTyping();
    })
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, async ({ new: m }) => {
      if (!names[m.user_id]) {
        const { data } = await sb.from("profiles").select("id, display_name").eq("id", m.user_id).maybeSingle();
        if (data) { names[data.id] = data.display_name; loadMembers(); }
      }
      const list = msgs[m.channel];
      if (typers[m.user_id]) { delete typers[m.user_id]; renderTyping(); }
      if (m.bot && typers["__ai"]) { delete typers["__ai"]; renderTyping(); }
      if (list && !list.some((x) => x.id === m.id)) list.push(m);
      if (m.channel === cur) { renderLog(true); markSeen(); }
      else { unread[m.channel] = true; renderChannels(); }
      if (m.user_id !== me.id || m.bot) notify(m);
    })
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "messages" }, ({ old }) => {
      for (const ch in msgs) msgs[ch] = msgs[ch].filter((x) => x.id !== old.id);
      renderLog();
    })
    .subscribe((s) => {
      if (s === "SUBSCRIBED") live.track({ at: Date.now() });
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
  if (cur !== id) clearReply();
  cur = id; unread[id] = false;
  history.replaceState(null, "", location.pathname + "#" + id);
  const c = CHANNELS.find((x) => x.id === id);
  $("title").textContent = "# " + c.id; $("desc").textContent = c.desc;
  $("box").placeholder = `Message #${c.id}  \u00b7  type @ai to ask AI`;
  renderChannels();
  $("box").value = load("sv-draft-" + id, ""); fit(); updateSend(); renderTyping();
  if (!msgs[id]) {
    $("log").innerHTML = '<p class="empty">Loading messages…</p>';
    const { data, error } = await sb.from("messages").select("id, channel, user_id, body, attachments, reply_to, bot, created_at")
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
const AI_NAME = "Sorvane AI";
const who = (m) => (m.bot ? "bot:" + m.bot : m.user_id);
const displayName = (m) => (m.bot === "ai" ? AI_NAME : nameOf(m.user_id));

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
    const row = document.createElement("div"); row.className = "m"; row.id = "m-" + m.id;
    const cont = prev && who(prev) === who(m) && new Date(m.created_at) - new Date(prev.created_at) < 5 * 60e3;
    if (cont) {
      row.classList.add("cont");
      const ct = document.createElement("span"); ct.className = "ctime"; ct.textContent = fmtT(m.created_at); row.append(ct);
    } else {
      const av = m.bot === "ai" ? aiAvatar() : avatar(m.user_id, nameOf(m.user_id), document.createElement("span"));
      row.append(av);
      const meta = document.createElement("div"); meta.className = "meta";
      const by = document.createElement("span"); by.className = "by"; by.textContent = displayName(m);
      if (m.bot === "ai") { const tag = document.createElement("span"); tag.className = "tag"; tag.textContent = "AI"; by.append(" ", tag); }
      const t = document.createElement("time"); t.textContent = fmtT(m.created_at); t.dateTime = m.created_at;
      meta.append(by, t);
      const wrap = document.createElement("div"); wrap.append(meta);
      content(m, wrap);
      row.append(wrap);
    }
    if (cont) { const wrap = document.createElement("div"); wrap.className = "tx-wrap"; content(m, wrap); row.append(wrap); }
    const acts = document.createElement("div"); acts.className = "acts";
    const r = document.createElement("button"); r.type = "button"; r.className = "act"; r.textContent = "Reply";
    r.addEventListener("click", () => startReply(m)); acts.append(r);
    if (m.user_id === me.id) {
      const x = document.createElement("button"); x.type = "button"; x.className = "act del"; x.textContent = "Delete";
      x.addEventListener("click", () => del(m, x)); acts.append(x);
    }
    row.append(acts);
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
  const paths = (Array.isArray(m.attachments) ? m.attachments : []).map((f) => f.path);
  if (paths.length) sb.storage.from(BUCKET).remove(paths);
  msgs[cur] = msgs[cur].filter((x) => x.id !== m.id); renderLog();
}

/* ---------- message content ---------- */
function content(m, wrap) {
  if (m.reply_to) {
    const orig = (msgs[m.channel] || []).find((x) => x.id === m.reply_to);
    const q = document.createElement("button"); q.type = "button"; q.className = "quote";
    const qn = document.createElement("span"); qn.className = "qn"; qn.textContent = orig ? displayName(orig) : "Earlier message";
    const qt = document.createElement("span"); qt.className = "qt"; qt.textContent = orig ? snippet(orig) : "Original message isn't loaded";
    q.append(qn, qt); q.addEventListener("click", () => jumpTo(m.reply_to)); wrap.append(q);
  }
  if (m.body) { const tx = document.createElement("div"); tx.className = "tx"; tx.textContent = m.body; wrap.append(tx); }
  for (const f of Array.isArray(m.attachments) ? m.attachments : []) {
    const box = document.createElement("div"); box.className = "att";
    if (/^image\//.test(f.type || "")) {
      const img = document.createElement("img"); img.alt = f.name || "Image"; img.loading = "lazy";
      if (f.w && f.h) { img.width = f.w; img.height = f.h; img.style.aspectRatio = f.w + "/" + f.h; img.style.height = "auto"; }
      signed(f.path).then((u) => { if (u) img.src = u; });
      img.addEventListener("click", () => signed(f.path).then((u) => u && view(u, f.name)));
      box.append(img);
    } else {
      const a = document.createElement("a"); a.className = "file"; a.target = "_blank"; a.rel = "noopener";
      a.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z M14 3v5h5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
      const t = document.createElement("span"); t.style.minWidth = "0";
      const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = f.name || "File";
      const sz = document.createElement("div"); sz.className = "sz"; sz.textContent = size(f.size);
      t.append(nm, sz); a.append(t);
      signed(f.path, f.name).then((u) => { if (u) a.href = u; });
      box.append(a);
    }
    wrap.append(box);
  }
}
const urls = {};
async function signed(path, download) {
  const key = path + (download ? "|d" : "");
  const c = urls[key]; if (c && c.exp > Date.now()) return c.url;
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 3600, download ? { download } : undefined);
  if (error) return null;
  urls[key] = { url: data.signedUrl, exp: Date.now() + 50 * 60e3 };
  return data.signedUrl;
}
function size(n) { if (!n) return ""; const u = ["B", "KB", "MB", "GB"]; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + " " + u[i]; }
function view(url, name) {
  const v = document.createElement("div"); v.className = "viewer"; v.tabIndex = -1;
  const img = document.createElement("img"); img.src = url; img.alt = name || "Image"; v.append(img);
  const close = () => { v.remove(); document.removeEventListener("keydown", esc); };
  const esc = (e) => { if (e.key === "Escape") close(); };
  v.addEventListener("click", close); document.addEventListener("keydown", esc);
  document.body.append(v); v.focus();
}

/* ---------- attachments waiting to send ---------- */
let pending = [];
function addFiles(list) {
  for (const f of list) {
    if (f.size > MAX_FILE) { $("status").textContent = `${f.name} is too big (25 MB max per file).`; continue; }
    const p = { file: f, id: Math.random().toString(36).slice(2) };
    if (f.type.startsWith("image/")) p.preview = URL.createObjectURL(f);
    pending.push(p);
  }
  renderPending(); updateSend(); $("box").focus();
}
function renderPending() {
  const el = $("pending"); el.innerHTML = ""; el.hidden = !pending.length;
  for (const p of pending) {
    const c = document.createElement("div"); c.className = "chip";
    if (p.preview) { const i = document.createElement("img"); i.src = p.preview; i.alt = ""; c.append(i); }
    const n = document.createElement("span"); n.className = "nm"; n.textContent = p.file.name; c.append(n);
    const x = document.createElement("button"); x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", "Remove " + p.file.name);
    x.addEventListener("click", () => { if (p.preview) URL.revokeObjectURL(p.preview); pending = pending.filter((q) => q !== p); renderPending(); updateSend(); });
    c.append(x); el.append(c);
  }
}
function dims(file) {
  return new Promise((res) => {
    if (!file.type.startsWith("image/")) return res(null);
    const i = new Image(); const u = URL.createObjectURL(file);
    i.onload = () => { res({ w: i.naturalWidth, h: i.naturalHeight }); URL.revokeObjectURL(u); };
    i.onerror = () => { res(null); URL.revokeObjectURL(u); };
    i.src = u;
  });
}
function updateSend() { $("send").disabled = sending || (!$("box").value.trim() && !pending.length); }

let sending = false;
async function post() {
  const box = $("box"), body = box.value.trim();
  if ((!body && !pending.length) || sending) return;
  sending = true; updateSend(); $("status").textContent = "";
  const files = pending.slice(), attachments = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i].file;
      $("status").textContent = files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : "Uploading…";
      const safe = f.name.replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
      const path = `${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
      const { error } = await sb.storage.from(BUCKET).upload(path, f, { contentType: f.type || "application/octet-stream" });
      if (error) throw new Error(`Couldn't upload ${f.name}: ${error.message}`);
      const d = await dims(f);
      attachments.push({ path, name: f.name, type: f.type || "", size: f.size, ...(d || {}) });
    }
    const row = { channel: cur, body };
    if (replyTo) row.reply_to = replyTo.id;
    if (attachments.length) row.attachments = attachments;
    const { data, error } = await sb.from("messages").insert(row).select().single();
    if (error) throw new Error("Message not sent: " + error.message);
    box.value = ""; fit(); try { localStorage.removeItem("sv-draft-" + cur); } catch {}
    for (const p of files) if (p.preview) URL.revokeObjectURL(p.preview);
    pending = []; renderPending();
    const list = msgs[cur]; if (list && !list.some((x) => x.id === data.id)) list.push(data);
    $("status").textContent = "";
    clearReply(); typingStop(); renderLog(true); markSeen();
    const ask = body.match(/^@ai\b[\s,:]*([\s\S]*)$/i);
    if (ask) askAI(ask[1], cur, data.id);
  } catch (e) {
    $("status").textContent = e.message;
  }
  sending = false; updateSend();
}

/* ---------- typing indicator ---------- */
const typers = {};
let lastTyping = 0;
function typingPing() {
  if (!live || Date.now() - lastTyping < 2000) return;
  lastTyping = Date.now();
  live.send({ type: "broadcast", event: "typing", payload: { uid: me.id, ch: cur } });
}
function typingStop() { if (live && lastTyping) live.send({ type: "broadcast", event: "typing", payload: { uid: me.id, stop: true } }); lastTyping = 0; }
function renderTyping() {
  const now = Date.now();
  const who = Object.entries(typers).filter(([, t]) => t.ch === cur && t.until > now).map(([u]) => (u === "__ai" ? AI_NAME + " is thinking" : names[u] || "Someone"));
  $("typing").textContent = !who.length ? "" : who.length === 1 ? (who[0].endsWith("thinking") ? who[0] + "…" : `${who[0]} is typing…`) : who.length === 2 ? `${who[0]} and ${who[1]} are typing…` : "Several people are typing…";
}
setInterval(renderTyping, 1000);

/* ---------- @ai assistant ---------- */
function aiAvatar() {
  const el = document.createElement("span"); el.className = "av ai"; el.setAttribute("aria-hidden", "true");
  el.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z M18 14l.9 2.1L21 17l-2.1.9L18 20l-.9-2.1L15 17l2.1-.9Z" fill="currentColor"/></svg>';
  return el;
}
async function askAI(question, channel, replyId) {
  if (!question.trim()) { $("status").textContent = "Type your question after @ai, e.g. “@ai summarise this idea”."; return; }
  names["__ai"] = AI_NAME;
  typers["__ai"] = { ch: channel, until: Date.now() + 60000 }; renderTyping();
  live?.send({ type: "broadcast", event: "typing", payload: { uid: "__ai", ch: channel } });
  try {
    const { data, error } = await sb.functions.invoke("ask-ai", { body: { question, channel, reply_to: replyId } });
    let msg = data?.error;
    if (error) { try { msg = (await error.context?.json())?.error || error.message; } catch { msg = error.message; } }
    if (msg) $("status").textContent = "AI: " + msg;
  } catch (e) { $("status").textContent = "AI: " + (e.message || "couldn't reach the assistant."); }
  delete typers["__ai"]; renderTyping();
  live?.send({ type: "broadcast", event: "typing", payload: { uid: "__ai", stop: true } });
}

/* ---------- replies ---------- */
let replyTo = null;
function snippet(m) {
  const files = Array.isArray(m.attachments) ? m.attachments : [];
  const t = (m.body || "").replace(/\s+/g, " ").trim();
  if (t) return t.length > 120 ? t.slice(0, 120) + "…" : t;
  return files.some((f) => /^image\//.test(f.type || "")) ? "Image" : files.length ? "File" : "Message";
}
function startReply(m) {
  replyTo = m;
  $("replying-n").textContent = "Replying to " + displayName(m);
  $("replying-t").textContent = snippet(m);
  $("replying").hidden = false;
  $("box").focus();
}
function clearReply() { replyTo = null; $("replying").hidden = true; }
function jumpTo(id) {
  const el = document.getElementById("m-" + id);
  if (!el) { $("status").textContent = "That message is too old to show here."; setTimeout(() => ($("status").textContent = ""), 3000); return; }
  el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
}

/* ---------- members and activity ---------- */
let members = [];          // [{ id, display_name, last_seen }]
let online = new Set();    // user ids with the chat open right now
async function loadMembers() {
  const { data } = await sb.from("profiles").select("id, display_name, last_seen").order("display_name");
  members = data || [];
  for (const p of members) names[p.id] = p.display_name;
  renderMembers();
}
function ago(t) {
  if (!t) return "Not active yet";
  const s = (Date.now() - new Date(t)) / 1000;
  if (s < 120) return "Active just now";
  if (s < 3600) return `Active ${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `Active ${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `Active ${Math.floor(s / 86400)}d ago`;
  return "Active " + new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
}
function renderMembers() {
  const box = $("members"); if (!box) return;
  const list = [...members].sort((a, b) => (online.has(b.id) - online.has(a.id)) || new Date(b.last_seen || 0) - new Date(a.last_seen || 0));
  $("mem-count").textContent = `${online.size || (me ? 1 : 0)} online · ${members.length}`;
  box.innerHTML = "";
  for (const p of list) {
    const on = online.has(p.id) || p.id === me.id;
    const row = document.createElement("div"); row.className = "mem" + (on ? " on" : "");
    const av = avatar(p.id, p.display_name, document.createElement("span")); av.classList.add("sm");
    const dot = document.createElement("span"); dot.className = "pres"; av.append(dot);
    const t = document.createElement("div"); t.className = "mem-t";
    const n = document.createElement("div"); n.className = "mem-n"; n.textContent = p.display_name + (p.id === me.id ? " (you)" : "");
    const st = document.createElement("div"); st.className = "mem-s"; st.textContent = on ? "Online" : ago(p.last_seen);
    t.append(n, st); row.append(av, t); row.title = `${p.display_name}: ${st.textContent}`;
    box.append(row);
  }
}
async function heartbeat() {
  if (!me || document.hidden) return;
  await sb.from("profiles").update({ last_seen: new Date().toISOString() }).eq("id", me.id);
}
setInterval(heartbeat, 120000);
setInterval(() => { if (me && !document.hidden) loadMembers(); }, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && me) { heartbeat(); loadMembers(); } });

/* ---------- notifications ---------- */
const canNotify = "Notification" in window;
let notifOn = load("sv-notify", null); // null = not asked yet
let missed = 0;
const BASE_TITLE = document.title;
function renderBell() {
  const b = $("bell"), perm = canNotify ? Notification.permission : "denied";
  const on = notifOn !== false && perm === "granted";
  b.dataset.state = on ? "on" : "off";
  b.title = on ? "Notifications on (click to turn off)" : perm === "denied" ? "Notifications are blocked in your browser settings" : "Turn on notifications";
  $("notice").hidden = !(canNotify && perm === "default" && notifOn === null);
}
async function enableNotify() {
  if (!canNotify) return ($("status").textContent = "This browser doesn't support notifications. On iPhone, add the chat to your Home Screen first.");
  let perm = Notification.permission;
  if (perm === "default") perm = await Notification.requestPermission();
  notifOn = perm === "granted"; save("sv-notify", notifOn);
  if (perm === "denied") $("status").textContent = "Notifications are blocked. Allow them for this site in your browser settings.";
  renderBell();
}
$("bell").addEventListener("click", () => {
  if (canNotify && Notification.permission === "granted" && notifOn !== false) { notifOn = false; save("sv-notify", false); renderBell(); }
  else enableNotify();
});
$("notice-on").addEventListener("click", enableNotify);
$("notice-no").addEventListener("click", () => { notifOn = false; save("sv-notify", false); renderBell(); });

let audioCtx = null;
function ping() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime;
    o.type = "sine"; o.frequency.setValueAtTime(880, t); o.frequency.exponentialRampToValueAtTime(660, t + 0.18);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.12, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.32);
  } catch {}
}
function notify(m) {
  const away = document.hidden || !document.hasFocus();
  if (!away && m.channel === cur) return;
  if (away) { missed++; document.title = `(${missed}) ${BASE_TITLE}`; }
  if (notifOn === false) return;
  ping();
  if (!away || !canNotify || Notification.permission !== "granted") return;
  const files = Array.isArray(m.attachments) ? m.attachments : [];
  const text = m.body ? m.body.slice(0, 140) : files.some((f) => /^image\//.test(f.type || "")) ? "Sent an image" : files.length ? "Sent a file" : "New message";
  try {
    const n = new Notification(`${m.bot === "ai" ? AI_NAME : names[m.user_id] || "Someone"} in #${m.channel}`, { body: text, icon: "favicon.png", tag: "sv-" + m.channel, renotify: true });
    n.onclick = () => { window.focus(); if (m.channel !== cur) openChannel(m.channel); n.close(); };
  } catch {}
}
function clearMissed() { if (!document.hidden && document.hasFocus()) { missed = 0; document.title = BASE_TITLE; } }
document.addEventListener("visibilitychange", clearMissed);
window.addEventListener("focus", clearMissed);

/* ---------- emoji picker ---------- */
let picker = null;
async function toggleEmoji() {
  const pop = $("emoji-pop"), btn = $("emoji");
  if (!pop.hidden) { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); return; }
  if (!picker) {
    try { await import("https://cdn.jsdelivr.net/npm/emoji-picker-element@1.30.0/index.js"); } catch { $("status").textContent = "Couldn't load emojis. Check your connection."; return; }
    picker = document.createElement("emoji-picker");
    const dark = matchMedia("(prefers-color-scheme: dark)").matches; picker.classList.add(dark ? "dark" : "light");
    picker.addEventListener("emoji-click", (e) => insertText(e.detail.unicode));
    pop.append(picker);
  }
  pop.hidden = false; btn.setAttribute("aria-expanded", "true");
}
function insertText(t) {
  const b = $("box"); const s0 = b.selectionStart ?? b.value.length, s1 = b.selectionEnd ?? b.value.length;
  b.value = b.value.slice(0, s0) + t + b.value.slice(s1);
  b.selectionStart = b.selectionEnd = s0 + t.length;
  b.focus(); fit(); updateSend(); save("sv-draft-" + cur, b.value);
}
document.addEventListener("click", (e) => {
  const pop = $("emoji-pop");
  if (!pop.hidden && !pop.contains(e.target) && !$("emoji").contains(e.target)) { pop.hidden = true; $("emoji").setAttribute("aria-expanded", "false"); }
});

function fit() { const b = $("box"); b.style.height = "auto"; b.style.height = Math.min(b.scrollHeight, 180) + "px"; }

$("form").addEventListener("submit", (e) => { e.preventDefault(); post(); });
$("box").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); post(); }
  else if (e.key === "Escape" && replyTo) { e.preventDefault(); clearReply(); }
});
$("replying-x").addEventListener("click", () => { clearReply(); $("box").focus(); });
$("box").addEventListener("input", () => { fit(); updateSend(); save("sv-draft-" + cur, $("box").value); if ($("box").value.trim()) typingPing(); else typingStop(); });
$("box").addEventListener("paste", (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } });
$("attach").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (e) => { addFiles([...e.target.files]); e.target.value = ""; });
$("emoji").addEventListener("click", toggleEmoji);
{
  const room = document.querySelector(".room"); let depth = 0;
  room.addEventListener("dragenter", (e) => { if ([...e.dataTransfer.types].includes("Files")) { depth++; $("drop").hidden = false; } });
  room.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; $("drop").hidden = true; } });
  room.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
  room.addEventListener("drop", (e) => { e.preventDefault(); depth = 0; $("drop").hidden = true; addFiles([...e.dataTransfer.files]); });
}

if (SUPABASE_URL.includes("YOUR-PROJECT-ID")) {
  authForm("signin-form", "Setup needed: add your Supabase URL and key to config.js (see README).");
}
