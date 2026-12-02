const express = require("express");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "bitte-aendern";
const DATA_FILE = process.env.DATA_FILE || "./data.json";
const TITLE = process.env.TITLE || "U19 TSG Öhringen – Einzelgespräche";
const SHOW_NAMES = process.env.SHOW_NAMES !== "0"; // 0 = Namen anderer Spieler verbergen

// Standard-Termine: werden beim ersten Start automatisch angelegt.
// Format: Tag -> Uhrzeiten (je 30 Minuten)
const DEFAULT_SLOTS = [
  ["Dienstag, 08.12.", ["18:00", "18:30", "19:00", "19:30", "20:00"]],
  ["Mittwoch, 09.12.", ["18:00", "18:30", "19:00", "19:30", "20:00"]],
  ["Donnerstag, 10.12.", ["18:00", "18:30", "19:00", "19:30"]],
  ["Dienstag, 15.12.", ["18:00", "18:30", "19:00", "19:30", "20:00"]],
  ["Donnerstag, 17.12.", ["18:00", "18:30", "19:00"]],
];

const newSlot = (label) => ({ id: crypto.randomUUID(), label, name: null, bookedAt: null });

// Datenformat: { slots: [{ id, label, name|null, bookedAt|null }] }
// Speicher: Mit DATABASE_URL (Postgres) bleiben die Daten dauerhaft erhalten.
// Ohne DATABASE_URL wird eine Datei genutzt (bei Render Free geht sie bei Neustarts verloren).
let db = { slots: [] };
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DB_SSL === "0" ? false : { rejectUnauthorized: false },
  });
}

let chain = Promise.resolve();
const save = () => {
  chain = chain.then(async () => {
    const json = JSON.stringify(db, null, 2);
    if (pool) {
      await pool.query(
        "INSERT INTO kv (key, value) VALUES ('db', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
        [json]
      );
    } else {
      fs.writeFileSync(DATA_FILE, json);
    }
  }).catch((e) => console.error("SPEICHERN FEHLGESCHLAGEN:", e.message));
  return chain;
};

async function init() {
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const r = await pool.query("SELECT value FROM kv WHERE key = 'db'");
    if (r.rows[0]) db = JSON.parse(r.rows[0].value);
  } else {
    try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch {}
  }
  if (!db.slots || !db.slots.length) {
    db.slots = DEFAULT_SLOTS.flatMap(([day, times]) =>
      times.map((t) => newSlot(day + " – " + t + " Uhr (30 Min.)"))
    );
    await save();
  }
  console.log(pool ? "Speicher: Datenbank (dauerhaft)" : "Speicher: Datei (geht bei Render Free verloren)");
}

const app = express();
app.use(express.json());
const isAdmin = (req) => req.get("x-admin-key") === ADMIN_KEY;
const clean = (v) => String(v || "").trim().replace(/\s+/g, " ").slice(0, 60);
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// --- Öffentlich ---
app.get("/api/slots", (req, res) => {
  res.json(db.slots.map((s) => ({
    id: s.id, label: s.label, taken: !!s.name, name: SHOW_NAMES ? s.name : null,
  })));
});

// Jede Person hat genau einen Termin. Ein Wechsel ist nur über die Verwaltung möglich.
app.post("/api/book", async (req, res) => {
  const name = clean(req.body.name);
  const slot = db.slots.find((s) => s.id === req.body.id);
  if (!name) return res.status(400).json({ error: "Bitte gib deinen Namen ein." });
  if (!slot) return res.status(404).json({ error: "Termin nicht gefunden." });
  const existing = db.slots.find((s) => same(s.name, name));
  if (existing && existing === slot) return res.json({ ok: true, label: slot.label });
  if (existing)
    return res.status(409).json({ error: "Du hast bereits einen Termin: " + existing.label + ". Eine Änderung ist nur über den Admin möglich." });
  if (slot.name)
    return res.status(409).json({ error: "Dieser Termin ist leider schon vergeben. Bitte wähle einen anderen." });
  slot.name = name;
  slot.bookedAt = new Date().toISOString();
  await save();
  res.json({ ok: true, label: slot.label });
});

// --- Admin ---
const guard = (req, res, next) =>
  isAdmin(req) ? next() : res.status(401).json({ error: "Falscher Schlüssel" });

app.get("/api/admin/slots", guard, (req, res) => res.json(db.slots));

app.post("/api/admin/slots", guard, async (req, res) => {
  const labels = String(req.body.labels || "").split("\n").map((l) => l.trim()).filter(Boolean);
  labels.forEach((l) => db.slots.push(newSlot(l.slice(0, 120))));
  await save();
  res.json({ added: labels.length });
});

// Namen setzen/ändern (leer = Termin freigeben)
app.put("/api/admin/slots/:id/name", guard, async (req, res) => {
  const s = db.slots.find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Termin nicht gefunden." });
  const name = clean(req.body.name);
  s.name = name || null;
  s.bookedAt = name ? new Date().toISOString() : null;
  await save();
  res.json({ ok: true });
});

app.delete("/api/admin/slots/:id", guard, async (req, res) => {
  db.slots = db.slots.filter((x) => x.id !== req.params.id);
  await save();
  res.json({ ok: true });
});

// --- Seiten ---
const css = `
:root{--bg:#f6f6f6;--fg:#1a1a1a;--muted:#6b6b6b;--line:#e2e2e2;--card:#fff;--accent:#c8102e;--accent-dark:#a30d25;--accent-soft:#fdeaed;--taken:#f0f0f0}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{background:var(--accent);color:#fff;padding:18px 16px}
header div{max-width:520px;margin:0 auto;font-size:1.25rem;font-weight:700;display:flex;align-items:center;gap:12px}
header img{height:60px;width:auto;background:#fff;border-radius:8px;padding:4px}
main{max-width:520px;margin:0 auto;padding:24px 16px 80px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:16px}
h1{font-size:1.35rem;margin:0 0 4px}
h2{font-size:1rem;margin:0 0 10px}
h3{font-size:.95rem;margin:18px 0 8px;padding-bottom:4px;border-bottom:2px solid var(--accent)}
h3:first-of-type{margin-top:0}
.sub{color:var(--muted);margin:0 0 18px}
label{display:block;font-weight:600;margin-bottom:6px}
input,textarea{font:inherit;width:100%;padding:11px 12px;border:1px solid #cfcfcf;border-radius:8px;background:#fff;color:var(--fg)}
ul{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.slot{display:flex;align-items:center;gap:12px;width:100%;text-align:left;font:inherit;color:inherit;background:#fff;border:1.5px solid var(--line);border-radius:8px;padding:12px 14px;cursor:pointer}
.slot .dot{flex:none;width:18px;height:18px;border-radius:50%;border:2px solid #b5b5b5}
.slot .who{margin-left:auto;color:var(--muted);font-size:.9rem}
.slot:hover:not(:disabled){border-color:var(--accent)}
.slot.sel{border-color:var(--accent);background:var(--accent-soft)}
.slot.sel .dot,.slot.mine .dot{border-color:var(--accent);background:radial-gradient(var(--accent) 0 45%,transparent 50%)}
.slot.mine{border-color:var(--accent)}
.slot.locked{opacity:.5;cursor:not-allowed}
.slot:disabled{background:var(--taken);color:var(--muted);cursor:not-allowed}
.slot:disabled .l{text-decoration:line-through}
button.primary,button.ghost{font:inherit;font-weight:600;border-radius:8px;padding:11px 18px;cursor:pointer}
button.primary{border:0;background:var(--accent);color:#fff;width:100%;margin-top:16px}
button.primary:hover:not(:disabled){background:var(--accent-dark)}
button.primary:disabled{opacity:.4;cursor:not-allowed}
button.ghost{background:#fff;color:var(--accent);border:1.5px solid var(--line);padding:6px 10px;font-size:.9rem}
button:focus-visible,input:focus-visible,textarea:focus-visible,.slot:focus-visible{outline:3px solid #000;outline-offset:2px}
.row{display:flex;gap:8px;margin-top:12px;justify-content:flex-end}
.msg{padding:14px;border-radius:8px;background:var(--accent-soft);border:1px solid var(--accent);margin-bottom:16px}
.msg.err{background:#fff;color:var(--accent-dark)}
.adm li{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 0;border-bottom:1px solid var(--line);flex-wrap:wrap}
.adm .btns{display:flex;gap:6px;flex-wrap:wrap}
.free{color:var(--muted)}
`;
const send = (html) => (req, res) => res.type("html").send(html);

const publicHtml = `<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${TITLE}</title><link rel="icon" type="image/png" href="/logo.png"><link rel="apple-touch-icon" href="/logo.png"><style>${css}</style></head><body>
<header><div><img src="/logo.png" alt="TSG Öhringen" height="60">${TITLE}</div></header><main>
<h1>Termin wählen</h1><p class="sub">Gib deinen Namen ein und wähle genau einen Termin. Nach dem Eintragen ist keine Änderung mehr möglich.</p>
<div id="msg" role="status"></div>
<div id="hint" class="msg" style="white-space:pre-line" hidden></div>
<div class="card"><label for="n">Dein Name</label><input id="n" maxlength="60" autocomplete="name" placeholder="Vor- und Nachname"></div>
<div class="card"><div id="list">Lade …</div>
<button class="primary" id="ok" disabled>Termin eintragen</button></div>
</main><script>
const $=id=>document.getElementById(id);
const list=$("list"),n=$("n"),ok=$("ok"),msg=$("msg"),hint=$("hint");
let slots=[],sel=null,myName="";
try{myName=localStorage.getItem("booked")||""}catch{}
if(myName){n.value=myName;n.readOnly=true}
const cur=()=>(myName||n.value).trim().toLowerCase();
const mine=()=>slots.find(s=>s.name&&s.name.toLowerCase()===cur());
function render(){
  list.innerHTML="";
  const m=mine();
  hint.hidden=!m;
  if(m)hint.textContent="Du bist eingetragen: "+m.label+".\\nEine Änderung ist nur über den Admin möglich.";
  ok.hidden=!!m;
  ok.disabled=!(sel&&n.value.trim());
  if(!slots.length){list.textContent="Noch keine Termine angelegt.";return}
  let ul=null,lastDay=null;
  for(const s of slots){
    const parts=s.label.split(" – "),day=parts.length>1?parts[0]:"",time=parts.length>1?parts.slice(1).join(" – "):s.label;
    if(day!==lastDay){
      if(day){const h=document.createElement("h3");h.textContent=day;list.append(h)}
      ul=document.createElement("ul");list.append(ul);lastDay=day;
    }
    const li=document.createElement("li"),b=document.createElement("button");
    const isMine=m&&m.id===s.id;
    b.type="button";b.className="slot"+(sel===s.id?" sel":"")+(isMine?" mine":"");
    const d=document.createElement("span");d.className="dot";
    const l=document.createElement("span");l.className="l";l.textContent=time;
    b.append(d,l);
    const w=document.createElement("span");w.className="who";
    if(isMine){w.textContent="dein Termin";b.append(w);b.style.cursor="default"}
    else if(s.taken){b.disabled=true;w.textContent=s.name||"vergeben";b.append(w)}
    else if(m){b.classList.add("locked");b.setAttribute("aria-disabled","true")}
    else b.onclick=()=>{sel=s.id;render()};
    li.append(b);ul.append(li);
  }
}
async function load(){
  slots=await (await fetch("/api/slots")).json();
  if(myName&&!mine()){myName="";n.readOnly=false;try{localStorage.removeItem("booked")}catch{}}
  const m=mine();
  if(sel&&slots.find(s=>s.id===sel&&s.taken&&!(m&&m.id===sel)))sel=null;
  render();
}
n.oninput=render;
ok.onclick=async()=>{
  ok.disabled=true;
  const r=await fetch("/api/book",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:sel,name:n.value})});
  const j=await r.json();
  msg.className=r.ok?"":"msg err";
  msg.textContent=r.ok?"":j.error;
  if(r.ok){myName=n.value.trim();n.value=myName;n.readOnly=true;try{localStorage.setItem("booked",myName)}catch{}sel=null}
  window.scrollTo({top:0,behavior:"smooth"});
  await load();
};
load();setInterval(load,15000);
</script></body></html>`;

const adminHtml = `<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Verwaltung – ${TITLE}</title><link rel="icon" type="image/png" href="/logo.png"><link rel="apple-touch-icon" href="/logo.png"><style>${css}</style></head><body>
<header><div><img src="/logo.png" alt="TSG Öhringen" height="60">${TITLE} – Verwaltung</div></header><main>
<div class="card"><label for="k">Admin-Schlüssel</label><input id="k" type="password" autocomplete="off">
<button class="primary" id="login" style="margin-top:12px">Anmelden</button></div>
<div id="msg"></div>
<section id="adm" hidden>
<div class="card"><h2>Termine und Namen</h2><ul id="list" class="adm"></ul></div>
<div class="card"><h2>Weitere Termine hinzufügen</h2>
<textarea id="labels" rows="4" placeholder="Ein Termin pro Zeile, z. B.&#10;Dienstag, 22.12. – 18:00 Uhr (30 Min.)"></textarea>
<button class="primary" id="add">Hinzufügen</button></div>
</section></main><script>
const $=id=>document.getElementById(id);
const H=()=>({"Content-Type":"application/json","x-admin-key":$("k").value});
async function load(){
  const r=await fetch("/api/admin/slots",{headers:H()});
  if(!r.ok){$("msg").className="msg err";$("msg").textContent="Falscher Schlüssel.";$("adm").hidden=true;return}
  $("msg").textContent="";$("msg").className="";$("adm").hidden=false;
  const slots=await r.json();const ul=$("list");ul.innerHTML="";
  for(const s of slots){
    const li=document.createElement("li");
    const t=document.createElement("span");
    t.textContent=s.label+" – ";
    const who=document.createElement("strong");
    who.textContent=s.name||"frei";if(!s.name)who.className="free";
    t.append(who);li.append(t);
    const box=document.createElement("span");box.className="btns";
    const ren=document.createElement("button");ren.className="ghost";
    ren.textContent=s.name?"Name ändern":"Name eintragen";
    ren.onclick=async()=>{
      const v=prompt("Name für diesen Termin (leer lassen = Termin freigeben):",s.name||"");
      if(v===null)return;
      await fetch("/api/admin/slots/"+s.id+"/name",{method:"PUT",headers:H(),body:JSON.stringify({name:v})});load();
    };
    box.append(ren);
    if(s.name){const f=document.createElement("button");f.className="ghost";f.textContent="Freigeben";
      f.onclick=async()=>{await fetch("/api/admin/slots/"+s.id+"/name",{method:"PUT",headers:H(),body:JSON.stringify({name:""})});load()};box.append(f)}
    const d=document.createElement("button");d.className="ghost";d.textContent="Löschen";
    d.onclick=async()=>{if(confirm("Termin wirklich löschen?")){await fetch("/api/admin/slots/"+s.id,{method:"DELETE",headers:H()});load()}};
    box.append(d);li.append(box);ul.append(li);
  }
}
$("login").onclick=load;
$("add").onclick=async()=>{await fetch("/api/admin/slots",{method:"POST",headers:H(),body:JSON.stringify({labels:$("labels").value})});$("labels").value="";load()};
</script></body></html>`;

// Logo: liegt eine Datei logo.png neben server.js, wird sie genutzt, sonst das FUPA-Logo
const LOGO_FILE = path.join(__dirname, "logo.png");
const LOGO_URL = "https://image.fupa.net/club/kvjQibqSB4wi/800x800.png";
app.get("/logo.png", (req, res) =>
  fs.existsSync(LOGO_FILE) ? res.sendFile(LOGO_FILE) : res.redirect(LOGO_URL)
);

app.get("/", send(publicHtml));
app.get("/admin", send(adminHtml));

init().then(() => app.listen(PORT, () => console.log("Läuft auf Port " + PORT)))
  .catch((e) => { console.error("Start fehlgeschlagen:", e); process.exit(1); });
