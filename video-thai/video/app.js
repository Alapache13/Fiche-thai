// Lecteur vidéo thaï. Lit le lexique du constructeur (même site, même navigateur) sans jamais l'écrire.
const $ = id => document.getElementById(id);
const THAI_RE = /[฀-๿]/;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
};
const raw = k => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
let toastT;
function toast(m) { const t = $("toast"); t.textContent = m; t.style.display = "block"; clearTimeout(toastT); toastT = setTimeout(() => t.style.display = "none", 4000); }

// ---------- Lexique ----------
let lexicon = [], index = new Map(), builderCount = 0, extraCount = 0;
const normThai = s => String(s || "").replace(/ํา/g, "ำ").replace(/[​-‍﻿]/g, "").normalize("NFC");

// N'ouvre la base du constructeur que si elle existe : la créer vide casserait le constructeur.
function readBuilderLexicon() {
  return new Promise(res => {
    let r;
    try { r = indexedDB.open("thai_hub"); } catch (e) { return res([]); }
    r.onupgradeneeded = () => r.transaction.abort();
    r.onerror = e => { e.preventDefault(); res([]); };
    r.onsuccess = () => {
      const db = r.result;
      try {
        const q = db.transaction("kv", "readonly").objectStore("kv").get("lexicon");
        q.onsuccess = () => { db.close(); res(Array.isArray(q.result) ? q.result : []); };
        q.onerror = () => { db.close(); res([]); };
      } catch (e) { db.close(); res([]); }
    };
  });
}
// Base propre à ce lecteur, pour les fichiers chargés ici.
function ownDB(mode, fn) {
  return new Promise((res, rej) => {
    const r = indexedDB.open("thai_video", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const db = r.result, t = db.transaction("kv", mode), q = fn(t.objectStore("kv"));
      t.oncomplete = () => { db.close(); res(q.result); };
      t.onerror = () => { db.close(); rej(t.error); };
    };
  });
}
function mergeLists(...lists) {
  const m = new Map();
  lists.flat().forEach(w => {
    if (!w || !w.thai) return;
    const k = normThai(w.thai) + "\u0001" + w.cat, old = m.get(k);
    if (!old || (w.modifiedAt || 0) >= (old.modifiedAt || 0)) m.set(k, w);
  });
  return [...m.values()];
}
async function loadLexicon() {
  const builder = await readBuilderLexicon();
  let extra = [];
  try { extra = (await ownDB("readonly", s => s.get("extra"))) || []; } catch (e) {}
  builderCount = builder.length; extraCount = extra.length;
  lexicon = mergeLists(extra, builder);
  index = new Map();
  lexicon.forEach(w => { const k = normThai(w.thai); if (!index.has(k)) index.set(k, []); index.get(k).push(w); });
  $("lexstate").textContent = lexicon.length
    ? `📚 ${lexicon.length} entrées disponibles (constructeur : ${builderCount}${extraCount ? ", fichiers chargés ici : " + extraCount : ""})`
    : "📚 Aucun lexique trouvé sur cet appareil. Importe-le dans le constructeur, ou charge des fichiers ici.";
  cues.forEach(c => c.tokens = null);
  pruneUnknown(); renderSub(); renderList(); if (selected) showWord(selected.word, selected.context);
}
async function importLexFiles(files) {
  const found = [], bad = [];
  for (const f of files) {
    try {
      const d = JSON.parse((await f.text()).replace(/^﻿/, ""));
      const a = Array.isArray(d) ? d : d.lexique;
      if (!Array.isArray(a)) throw 0;
      found.push(...a.filter(x => x && x.thai && x.cat));
    } catch (e) { bad.push(f.name); }
  }
  if (found.length) {
    try {
      const old = (await ownDB("readonly", s => s.get("extra"))) || [];
      await ownDB("readwrite", s => s.put(mergeLists(old, found), "extra"));
    } catch (e) { toast("Ce navigateur n'a pas pu enregistrer les fichiers."); return; }
  }
  await loadLexicon();
  toast(`${found.length} entrée(s) lue(s)` + (bad.length ? ". Non reconnu(s) : " + bad.join(", ") : "."));
}

// ---------- Découpage (même principe que le lecteur du constructeur) ----------
function segmentThai(text) {
  if (window.Intl && Intl.Segmenter) return [...new Intl.Segmenter("th", { granularity: "word" }).segment(text)].map(s => ({ t: s.segment, w: !!s.isWordLike }));
  return text.split(/([฀-๿]+)/).filter(Boolean).map(t => ({ t, w: THAI_RE.test(t) }));
}
function analyze(text) {
  const segs = segmentThai(normThai(text)), out = [];
  for (let i = 0; i < segs.length;) {
    const s = segs[i];
    if (!s.w || !THAI_RE.test(s.t)) { out.push({ t: s.t, plain: true }); i++; continue; }
    let done = false;
    for (let n = Math.min(8, segs.length - i); n >= 1 && !done; n--) {
      const part = segs.slice(i, i + n);
      if (!part.every(q => q.w && THAI_RE.test(q.t))) continue;
      const cand = part.map(q => q.t).join("");
      if (index.has(cand)) { out.push({ t: cand, entries: index.get(cand) }); i += n; done = true; }
    }
    if (!done) { out.push({ t: s.t, entries: null }); i++; }
  }
  return repairCuts(out);
}
// Le découpage automatique coupe parfois au milieu d'un mot (« มา|ม่ายั|งอ|ยู่ »). Autour d'un mot non reconnu, on cherche
// alors un découpage entièrement fait de mots du lexique, sans tenir compte de ces coupures.
const BAD_START = /^[\u0E30-\u0E3A\u0E45\u0E47-\u0E4E]/, LEADING = /[เแโใไ]$/;
const canCut = (s, p) => p === 0 || p === s.length || (!BAD_START.test(s.slice(p)) && !LEADING.test(s.slice(0, p)));
// Le moins de mots possible, chacun d'au moins deux caractères (sauf le signe de répétition ๆ) ; null si une partie reste inconnue.
function tile(s) {
  const best = Array(s.length + 1).fill(null);
  best[s.length] = [];
  for (let i = s.length - 1; i >= 0; i--) {
    if (!canCut(s, i)) continue;
    for (let j = s.length; j > i; j--) {
      const w = s.slice(i, j);
      if (best[j] && canCut(s, j) && (w === "ๆ" ? i > 0 : w.length > 1 && index.has(w)) && (!best[i] || best[j].length + 1 < best[i].length)) best[i] = [w, ...best[j]];
    }
  }
  return best[0];
}
const unknownToken = t => !t.plain && !t.entries;
// Vrai si au moins un nouveau mot enjambe une ancienne coupure : sinon on ne touche à rien.
function mendsACut(oldTokens, words) {
  let p = 0, q = 0;
  const ends = new Set(words.map(w => p += w.length));
  return oldTokens.slice(0, -1).some(t => !ends.has(q += t.t.length));
}
function repairCuts(tokens) {
  for (let k = 0; k < tokens.length; k++) {
    if (!unknownToken(tokens[k])) continue;
    search: for (let size = 1; size <= 7; size++) {
      for (let a = Math.max(0, k - size + 1); a <= k && a + size <= tokens.length; a++) {
        const part = tokens.slice(a, a + size);
        if (part.some(t => t.plain)) continue;
        const words = tile(part.map(t => t.t).join(""));
        if (!words || !(mendsACut(part, words) || words.includes("ๆ"))) continue;
        tokens.splice(a, size, ...words.map(w => w === "ๆ" && !index.has(w) ? { t: w, plain: true } : { t: w, entries: index.get(w) }));
        k = a + words.length - 1;
        break search;
      }
    }
  }
  return tokens;
}
const tokensOf = c => c.tokens || (c.tokens = analyze(c.text));
// Sens courts : mêmes règles que le constructeur.
const GLOSS_LABEL = /^(?:Adjectif|Adverbe|Nom|Verbe|Pronom|Particule|Classificateur|Connecteur|Expression|Préposition|Conjonction|Marqueur|Quantificateur|Démonstratif|Négation)\b[^:]{0,40}:\s*/i;
function glossItems(txt) {
  let s = String(txt || "").trim().replace(/^\d+\)\s*/, "").replace(GLOSS_LABEL, "");
  const cut = s.search(/\.(\s|$)|\s:\s|\sExemples?\s?:|\sEx\s?:|\s—\s|\sLittéralement|\sLittéral/);
  if (cut > 0) s = s.slice(0, cut);
  const noPar = s.replace(/\s*\([^)]*\)/g, "").trim();
  if (noPar) s = noPar;
  return s.split(/\s*[,;\/]\s*/).map(x => x.trim()).filter(Boolean);
}

function glossList(w) {
  if (!w) return [""];
  if (w.court && String(w.court).trim()) {
    return String(w.court).split(/\s*\/\s*|\s*;\s*/).map(x => x.trim()).filter(Boolean).slice(0, 5);
  }
  const full = String(w.sens || "").trim();
  let items;
  if (/^\s*1\)/.test(full)) {
    // sens numérotés (1) … 2) …) : tous les sens du premier, puis le premier de chacun des suivants
    const parts = full.split(/\s*\b\d+\)\s+/).filter(x => x.trim());
    const first = glossItems(parts[0]);
    const others = parts.slice(1).map(p => glossItems(p)[0]).filter(Boolean);
    items = first.slice(0, Math.max(1, 4 - others.length)).concat(others);
  } else {
    items = glossItems(full);
  }
  if (items.length === 0) items = [full];
  return items.slice(0, 4).map(p => p.length > 40 ? p.slice(0, 40).replace(/\s+\S*$/, "") + "…" : p);
}
// Sous les sous-titres, un seul sens ; dans la fiche, trois au maximum.
// Les parenthèses sont retirées d'abord : un « : » à l'intérieur coupait le sens en plein milieu.
const glosses = e => glossList(Object.assign({}, e, { sens: String(e.sens || "").replace(/\s*\([^()]*\)/g, "") }));
function shortSense(e) {
  const g = glosses(e)[0] || "";
  return g.length > 32 ? g.slice(0, 32) + "…" : g;
}
function entryHTML(e, color) {
  const short = glosses(e).slice(0, 3).join(" / ");
  const more = [e.sens && e.sens.trim() !== short ? `<div>${esc(e.sens)}</div>` : "", e.note ? `<div><em>${esc(e.note)}</em></div>` : ""].filter(Boolean).join("");
  const head = `<span class="badge" style="background:${esc(color || "#475569")}">${esc(e.cat)}</span><b>${esc(e.rom)}</b> : ${esc(short)}`;
  return more ? `<div class="entry"><details><summary>${head} <span class="muted">▾ détail</span></summary><div class="more">${more}</div></details></div>` : `<div class="entry">${head}</div>`;
}

// ---------- Sous-titres ----------
const toSec = s => s.replace(",", ".").split(":").reduce((a, x) => a * 60 + parseFloat(x), 0);
function parseSubs(text) {
  const lines = String(text).replace(/\r/g, "").split("\n").map(l => l.trim());
  let out = [];
  if (lines.some(l => l.includes("-->"))) {
    let cur = null;
    for (const l of lines) {
      const m = l.match(/^((?:\d+:)?\d+:\d+(?:[.,]\d+)?)\s*-->\s*((?:\d+:)?\d+:\d+(?:[.,]\d+)?)/);
      if (m) { cur = { start: toSec(m[1]), end: toSec(m[2]), text: "" }; out.push(cur); }
      else if (!l) cur = null;
      else if (cur) cur.text += (cur.text ? " " : "") + l.replace(/<[^>]*>/g, "");
    }
  } else {
    // Transcription copiée depuis YouTube : le temps puis le texte, sur une ou deux lignes.
    const unit = "(?:heures?|minutes?|secondes?|hours?|minutes?|seconds?|ชั่วโมง|นาที|วินาที)";
    const spoken = new RegExp(`^(?:\\d+\\s*${unit}(?:\\s*(?:et|and|,)?\\s*)?)+`, "i");
    let cur = null;
    for (const l of lines) {
      const m = l.match(/^((?:\d{1,2}:)?\d{1,2}:\d{2})\s*(.*)$/);
      let rest = l;
      if (m) { cur = { start: toSec(m[1]), end: null, text: "" }; out.push(cur); rest = m[2]; }
      rest = rest.replace(spoken, "").trim();
      if (cur && rest && THAI_RE.test(rest)) cur.text += (cur.text ? " " : "") + rest;
    }
  }
  out = out.filter(c => c.text && THAI_RE.test(c.text)).sort((a, b) => a.start - b.start);
  out.forEach((c, i) => {
    const n = out[i + 1];
    if (c.end === null) c.end = n ? n.start : c.start + 6;
    else if (n && n.start > c.start && n.start < c.end) c.end = n.start;
  });
  return out;
}

// ---------- État et affichage ----------
let cues = [], cur = -1, videoId = "", offset = 0, tab = "t", selected = null;
let tr = {}, summary = "", title = "", renamed = false, appliedSubs = "";
let info = { channel: "", folder: "", folderAt: 0, pos: 0, posAt: 0 };
const opts = Object.assign({ rom: false, sens: false, blur: false, fr: true, autopause: false, loop: false, skipauto: true, endnext: true }, store.get("thai_video_opts", {}));
let unknown = store.get("thai_video_unknown", {}), ignored = new Set(store.get("thai_video_ignored", []));

function wordsHTML(c, ci) {
  return tokensOf(c).map((t, i) => {
    if (t.plain) return esc(t.t);
    const e = t.entries && t.entries[0];
    const cls = e || ignored.has(t.t) ? "" : " unk";
    const sel = selected && selected.word === t.t ? " sel" : "";
    return `<span class="w${cls}${sel}" data-c="${ci}" data-i="${i}">${esc(t.t)}<small class="r">${e ? esc(e.rom) : ""}</small><small class="s">${e ? esc(shortSense(e)) : ""}</small></span>`;
  }).join("");
}
// ---------- Traduction (copier-coller avec Claude) ----------
const BATCH = 60;
const cueKey = c => c.start + "|" + c.text;
// Empreinte des sous-titres : évite d'importer la réponse d'une autre vidéo.
function trCode() {
  let h = 0x811c9dc5;
  for (const ch of videoId + cues.map(cueKey).join("\n")) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(36);
}
const missing = () => cues.map((c, i) => i).filter(i => !tr[cueKey(cues[i])] && !isSkipped(i));
const nCheck = () => cues.filter(c => tr[cueKey(c)] && tr[cueKey(c)].check).length;
const activeCount = () => cues.filter((c, i) => !isSkipped(i)).length;
function trHTML(c) {
  const t = c && tr[cueKey(c)];
  if (!opts.fr || !t) return "";
  const i = cues.indexOf(c);
  const check = t.check ? `<span class="doubt">⚠️ à vérifier : le texte thaï a changé${t.was ? ` (avant : <span lang="th">${esc(t.was)}</span>)` : ""}<span class="trfix"><button class="sec" data-keep="${i}">Garder</button><button class="sec" data-retr="${i}">Retraduire</button></span></span>` : "";
  return `<span class="fr">${esc(t.fr)}</span>${check}${t.doute ? `<span class="doubt">⚠️ ${esc(t.doute)}</span>` : ""}`;
}
// Texte thaï corrigé à la même place : l'ancienne traduction est gardée, marquée « à vérifier ».
function carryEdited(before) {
  const used = new Set(cues.map(cueKey)), old = before.filter(o => tr[cueKey(o)] && !used.has(cueKey(o)));
  let n = 0;
  cues.forEach(c => {
    if (tr[cueKey(c)]) return;
    const k = old.findIndex(o => Math.abs(o.start - c.start) < 0.05);
    if (k < 0) return;
    const o = old.splice(k, 1)[0], t = tr[cueKey(o)];
    tr[cueKey(c)] = { fr: t.fr, doute: t.doute || "", check: true, was: t.check && t.was ? t.was : o.text }; n++;
  });
  return n;
}
function fixTr(btn) {
  const i = +(btn.dataset.keep ?? btn.dataset.retr), c = cues[i], t = c && tr[cueKey(c)];
  if (!t) return;
  if (btn.dataset.keep !== undefined) { delete t.check; delete t.was; }
  else { delete tr[cueKey(c)]; toast("Cette ligne sera dans la prochaine demande de traduction."); }
  saveVideo(); renderSub(); renderList();
}
function renderTrState() {
  $("trbox").hidden = tab !== "t" || !cues.length;
  const left = missing().length, total = activeCount(), done = total - left;
  $("trcopy").hidden = !left;
  $("trcopy").textContent = left > BATCH || done ? `🌐 Copier la demande (${Math.min(BATCH, left)} phrases)` : "🌐 Copier la demande de traduction";
  $("trstate").textContent = !cues.length ? "" : (!left ? `✅ Les ${total} lignes sont traduites.` : `${done} ligne(s) traduite(s) sur ${total}.`) + (skips.length ? ` (${cues.length - total} ignorée(s))` : "") + (nCheck() ? ` ⚠️ ${nCheck()} à vérifier.` : "");
}
function translatePrompt() {
  const ids = missing().slice(0, BATCH);
  const before = cues.slice(0, ids[0]).filter((c, i) => !isSkipped(i)).slice(-3).map(c => c.text).join("\n");
  const p = raw("thai_profile_text_v1");
  return `${p.trim() ? p : DEFAULT_PROFILE}

DEMANDE : traduis en français ces sous-titres d'une vidéo YouTube thaïe.
${summary ? `\nRésumé des passages déjà traduits : ${summary}\n` : ""}${before ? `\nLignes précédentes, pour le contexte (ne pas les traduire) :\n${before}\n` : ""}
Lignes à traduire :
${ids.map(i => `${i + 1}. ${cues[i].text}`).join("\n")}

Réponds UNIQUEMENT avec un objet JSON dans un bloc de code (rien après) :
{"code": "${trCode()}", "resume": "...", "phrases": [{"n": ${ids[0] + 1}, "fr": "...", "doute": ""}]}
- resume : le sens général de la vidéo en 2 à 4 phrases${summary ? ", en complétant le résumé précédent" : ""}.
- phrases : une entrée pour chaque ligne numérotée, avec le même numéro n.
- fr : français naturel. Une phrase peut être coupée entre plusieurs lignes : comprends-la en entier, puis donne à chaque ligne la partie qui lui correspond.
- doute : vide en général. Si la ligne semble mal transcrite ou ambiguë, explique-le brièvement au lieu d'inventer un sens.`;
}
function importTranslation(text) {
  let d;
  try { d = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (e) { d = null; }
  if (!d || !Array.isArray(d.phrases)) return toast("Réponse non reconnue. Copie tout le bloc de code de la réponse, ou demande-la à nouveau si elle est incomplète.");
  if (d.code !== trCode()) return toast("Cette réponse correspond à une autre vidéo ou à d'autres sous-titres.");
  let n = 0;
  d.phrases.forEach(x => { const c = x && cues[x.n - 1]; if (c && typeof x.fr === "string" && x.fr.trim()) { tr[cueKey(c)] = { fr: x.fr.trim(), doute: String(x.doute || "").trim() }; n++; } });
  if (!n) return toast("Aucune phrase traduite dans cette réponse.");
  if (typeof d.resume === "string" && d.resume.trim()) summary = d.resume.trim();
  opts.fr = true; store.set("thai_video_opts", opts);
  $("transwer").value = ""; $("trmanual").hidden = true;
  toast(`${n} ligne(s) traduite(s).` + (missing().length ? ` Il en reste ${missing().length}.` : ""));
  saveVideo(); toggleBtns(); renderSub(); renderList(); $("list").scrollTop = 0;
}
function explainPrompt() {
  const c = cues[cur], p = raw("thai_profile_text_v1");
  const around = cues.slice(Math.max(0, cur - 2), cur + 3).map(x => x.text).join("\n");
  return `${p.trim() ? p : DEFAULT_PROFILE}

DEMANDE : explique-moi cette ligne d'une vidéo YouTube thaïe.
Ligne : ${c.text}

Contexte (lignes autour) :
${around}

Réponds en trois parties courtes :
1. Sens naturel en français.
2. Mot à mot avec romanisation.
3. La structure grammaticale et ce qui est difficile. Signale une éventuelle erreur de sous-titrage.`;
}

// ---------- Calage des temps ----------
let timing = false, undo = [];
const srtTime = s => { const ms = Math.round(Math.max(0, s) * 1000), p = (n, l = 2) => String(n).padStart(l, "0"); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
const toSRT = list => list.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join("\n");
// Une ligne dont seul le temps a changé garde sa traduction (la plus proche si le même texte revient).
function carryTranslations(before) {
  const kept = new Set(cues.map(cueKey)), free = before.filter(c => tr[cueKey(c)] && !kept.has(cueKey(c)));
  cues.forEach(c => {
    if (tr[cueKey(c)]) return;
    let best = -1;
    free.forEach((o, i) => { if (o.text === c.text && (best < 0 || Math.abs(o.start - c.start) < Math.abs(free[best].start - c.start))) best = i; });
    if (best >= 0) tr[cueKey(c)] = tr[cueKey(free.splice(best, 1)[0])];
  });
}
// La phrase i commence à l'instant affiché par la vidéo.
function retime(i) {
  if (!ready || !player.getCurrentTime) return toast("La vidéo n'est pas prête.");
  if ($("subs").value !== appliedSubs) return toast("Tu as modifié le texte : clique d'abord sur « Utiliser ces sous-titres ».");
  const t = Math.round((player.getCurrentTime() - offset) * 1000) / 1000, list = cues.map(c => ({ ...c })), c = list[i], prev = list[i - 1], follow = $("follow").checked;
  const delta = t - c.start;
  if (t < 0 || (prev && t < prev.start + 0.1)) return toast("Ce moment précède la phrase d'avant : cale d'abord la phrase d'avant.");
  if (!follow && list[i + 1] && t > list[i + 1].start - 0.1) return toast("Ce moment dépasse la phrase suivante : coche « Déplacer aussi les suivantes ».");
  if (Math.abs(delta) < 0.001) return;
  const joined = prev && Math.abs(prev.end - c.start) < 0.05;
  if (follow) list.slice(i).forEach(x => { x.start += delta; x.end += delta; });
  else {
    const next = list[i + 1], limit = next ? next.start : Infinity;
    c.start = t; c.end = Math.min(c.end + delta, limit);
    if (c.end < t + 0.3) c.end = Math.min(limit, t + 2);
  }
  if (prev && (joined || prev.end > c.start || opts.endnext)) prev.end = c.start;
  // La fin d'une phrase suit le début de la suivante : plus besoin de la régler à la main.
  if (opts.endnext && !follow && list[i + 1] && list[i + 1].start > t + 0.3) c.end = list[i + 1].start;
  undo.push({ subs: appliedSubs, tr: { ...tr } });
  if (undo.length > 100) undo.shift();
  useTimes(toSRT(list), i);
  toast(`Phrase ${i + 1} calée (${delta > 0 ? "+" : "−"}${Math.abs(delta).toLocaleString("fr", { maximumFractionDigits: 1 })} s).`);
}
// Place la fin de la phrase i à l'instant affiché par la vidéo.
function retimeEnd(i) {
  if (!ready || !player.getCurrentTime) return toast("La vidéo n'est pas prête.");
  if ($("subs").value !== appliedSubs) return toast("Tu as modifié le texte : clique d'abord sur « Utiliser ces sous-titres ».");
  const t = Math.round((player.getCurrentTime() - offset) * 1000) / 1000, list = cues.map(c => ({ ...c })), c = list[i], next = list[i + 1];
  if (t < c.start + 0.2) return toast("La fin doit venir après le début de la phrase.");
  if (next && t > next.start + 0.001) return toast("Ce moment dépasse le début de la phrase suivante : cale d'abord la suivante.");
  if (Math.abs(t - c.end) < 0.001) return;
  const old = c.end; c.end = t;
  undo.push({ subs: appliedSubs, tr: { ...tr } });
  if (undo.length > 100) undo.shift();
  useTimes(toSRT(list), i);
  toast(`Fin de la phrase ${i + 1} calée (${t < old ? "−" : "+"}${Math.abs(t - old).toLocaleString("fr", { maximumFractionDigits: 1 })} s).`);
}
function useTimes(srt, i) {
  const before = cues, scroll = $("list").scrollTop;
  $("subs").value = appliedSubs = srt; cues = parseSubs(srt); carryTranslations(before);
  cur = Math.min(i, cues.length - 1); stopAt = null;
  saveVideo(); renderSub(); renderList(); $("list").scrollTop = scroll;
}
function undoTiming() {
  const last = undo.pop(); if (!last) return;
  tr = last.tr; useTimes(last.subs, Math.max(0, cur));
}
function renderTiming() {
  $("timebox").hidden = tab !== "t" || !cues.length;
  $("t-time").className = timing ? "on" : "sec"; $("t-time").setAttribute("aria-pressed", timing);
  $("timetools").hidden = !timing; $("endnext").checked = !!opts.endnext; $("undo").disabled = !undo.length;
}

// ---------- Passages à ignorer (pub, intro répétée…) ----------
// Repérés par leur temps dans la vidéo : ils restent justes quand on corrige le texte ou les temps des lignes.
let skips = [], marking = false, pending = null, freePass = null;
const cleanSkips = a => (Array.isArray(a) ? a : []).filter(p => p && isFinite(p.a) && isFinite(p.b) && p.b > p.a)
  .map(p => ({ a: +p.a, b: +p.b, name: String(p.name || "Passage").slice(0, 40) })).sort((x, y) => x.a - y.a);
const passageAt = t => skips.find(p => t >= p.a - 0.01 && t < p.b - 0.01);
const isSkipped = i => !!cues[i] && !!passageAt(cues[i].start);
const endOf = i => cues[i + 1] ? cues[i + 1].start : cues[i].end;
const mmss = x => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
const firstIdx = p => cues.findIndex(c => c.start >= p.a - 0.01 && c.start < p.b - 0.01);
const lastIdx = p => { for (let i = cues.length - 1; i >= 0; i--) if (cues[i].start >= p.a - 0.01 && cues[i].start < p.b - 0.01) return i; return -1; };
const overlaps = (a, b, except) => skips.some(p => p !== except && p.a < b - 0.01 && p.b > a + 0.01);
function stepFrom(i, dir) {
  let j = i + dir;
  while (j >= 0 && j < cues.length && isSkipped(j)) j += dir;
  return j < 0 || j >= cues.length ? Math.max(0, Math.min(cues.length - 1, i)) : j;
}
function changedSkips() { skips.sort((x, y) => x.a - y.a); saveVideo(); renderTrState(); renderList(); }
function addPassage(a, b, name) {
  if (overlaps(a, b)) return toast("Ce passage chevauche un passage déjà marqué.");
  skips.push({ a, b, name: name || "Passage" }); changedSkips();
  toast(`« ${name || "Passage"} » est ignoré (${mmss(a)}–${mmss(b)}).`);
}
function markCue(i) {
  if (pending === null || i < pending) { pending = i; toast("Début posé. Touche ✂️ sur la dernière ligne du passage."); return renderList(); }
  if (i === pending) { pending = null; return renderList(); }
  const a = cues[pending].start, b = endOf(i);
  if (overlaps(a, b)) return toast("Ce passage chevauche un passage déjà marqué.");
  const n = prompt("Nom de ce passage (pub, intro…) :", "Pub");
  if (n === null) return;
  pending = null; addPassage(a, b, n.trim().slice(0, 40));
}
function suggestRepeats() {
  const norm = c => c.text.replace(/\s+/g, ""), where = new Map(), out = [];
  cues.forEach((c, i) => { const k = norm(c); if (!where.has(k)) where.set(k, []); where.get(k).push(i); });
  for (let i = 0; i < cues.length;) {
    let best = null;
    for (const j of where.get(norm(cues[i]))) {
      if (j >= i) break;
      let k = 0;
      while (i + k < cues.length && j + k < i && norm(cues[i + k]) === norm(cues[j + k])) k++;
      if (!best || k > best.k) best = { j, k };
    }
    const chars = best ? cues.slice(i, i + best.k).reduce((n, c) => n + norm(c).length, 0) : 0;
    if (best && best.k >= 2 && chars >= 20) {
      const to = i + best.k - 1;
      if (!overlaps(cues[i].start, endOf(to))) out.push({ from: i, to, of: best.j });
      i += best.k;
    } else i++;
  }
  return out;
}
function renderMarks() {
  const show = tab === "t" && cues.length && (marking || skips.length);
  $("markbox").hidden = !show;
  $("t-mark").className = marking ? "on" : "sec"; $("t-mark").setAttribute("aria-pressed", marking);
  if (!show) return;
  $("skipauto").checked = !!opts.skipauto;
  const adj = (k, w, t) => `<button class="sec" data-mk="${w}:${k}">${t}</button>`;
  const rows = skips.map((p, k) => {
    const f = firstIdx(p), l = lastIdx(p), lines = f < 0 ? "aucune ligne" : f === l ? `ligne ${f + 1}` : `lignes ${f + 1} à ${l + 1}`;
    return `<div class="mk"><div><b>${esc(p.name)}</b> <span class="muted">${mmss(p.a)}–${mmss(p.b)} · ${lines}</span></div><div class="row">
      ${f >= 0 ? `<button class="sec" data-mk="hear:${k}" title="Aller écouter le début">🔊</button>` : ""}<button class="sec" data-mk="ren:${k}" aria-label="Renommer">✎</button><button class="sec" data-mk="del:${k}" aria-label="Retirer ce passage">✕</button>
      ${marking && f >= 0 ? adj(k, "sm", "début −1") + adj(k, "sp", "début +1") + adj(k, "em", "fin −1") + adj(k, "ep", "fin +1") : ""}</div></div>`;
  }).join("");
  const sug = marking ? suggestRepeats() : [];
  $("marklist").innerHTML = (rows || '<p class="muted">Aucun passage ignoré pour l\'instant.</p>') + (marking ? `<p class="muted" style="margin:8px 0 4px">${pending === null ? "Touche ✂️ sur la première ligne du passage, puis sur la dernière." : `Début : ligne ${pending + 1}. Touche ✂️ sur la dernière ligne (ou sur la même ligne pour annuler).`}</p>` : "")
    + (sug.length ? `<p class="muted" style="margin:8px 0 4px">Lignes qui reviennent à l'identique (suggestion) :</p>` + sug.map((x, k) => `<div class="mk"><div><span class="muted">lignes ${x.from + 1} à ${x.to + 1} (${mmss(cues[x.from].start)}) répètent les lignes ${x.of + 1}…</span></div><div class="row"><button class="sec" data-mk="shear:${x.from}">🔊</button><button data-mk="sadd:${x.from}:${x.to}">✂️ Ignorer</button></div></div>`).join("") : "");
}
function markAction(act) {
  const [w, a, b] = act.split(":"), k = +a, p = skips[k];
  if (w === "shear") return goTo(+a);
  if (w === "sadd") return addPassage(cues[+a].start, endOf(+b), "Répétition");
  if (!p) return;
  const f = firstIdx(p), l = lastIdx(p);
  if (w === "hear") return goTo(f);
  if (w === "del") { skips.splice(k, 1); return changedSkips(); }
  if (w === "ren") { const n = prompt("Nom du passage :", p.name); if (n === null) return; p.name = n.trim().slice(0, 40) || p.name; return changedSkips(); }
  let na = p.a, nb = p.b;
  if (w === "sm" && f > 0) na = cues[f - 1].start;
  else if (w === "sp" && f < l) na = cues[f + 1].start;
  else if (w === "em" && l > f) nb = endOf(l - 1);
  else if (w === "ep" && l < cues.length - 1) nb = endOf(l + 1);
  else return;
  if (overlaps(na, nb, p)) return toast("Cela chevaucherait un autre passage.");
  p.a = na; p.b = nb; changedSkips();
}

function renderSub() {
  const el = $("sub");
  el.className = (opts.rom ? "show-rom " : "") + (opts.sens ? "show-sens " : "") + (opts.blur ? "hidden-th" : "");
  if (!cues.length) el.innerHTML = '<span class="muted">Ajoute les sous-titres thaïs ci-dessous.</span>';
  else el.innerHTML = cur >= 0 ? wordsHTML(cues[cur], cur) : '<span class="muted">▶ Lance la vidéo ou choisis une phrase.</span>';
  $("trans").innerHTML = cur >= 0 ? trHTML(cues[cur]) : "";
}
function renderList() {
  $("nunk").textContent = Object.keys(unknown).length;
  $("tab-t").className = tab === "t" ? "on" : "sec"; $("tab-u").className = tab === "u" ? "on" : "sec";
  const el = $("list");
  renderTrState();
  renderTiming(); renderMarks();
  if (tab === "t") {
    el.innerHTML = cues.length ? (summary && opts.fr ? `<div id="summary"><b>Sens général</b><br>${esc(summary)}</div>` : "") + cues.map((c, i) => {
      const s = Math.floor(c.start);
      const pin = timing ? `<button class="sec pin" data-pin="${i}" title="Cette phrase commence maintenant" aria-label="Caler le début de la phrase ${i + 1} ici">📍</button><button class="sec pin" data-pinend="${i}" title="Cette phrase se termine maintenant" aria-label="Caler la fin de la phrase ${i + 1} ici">⏹</button>` : "";
      const sk = passageAt(c.start), cut = marking ? `<button class="${pending === i ? "" : "sec "}pin" data-mark="${i}" title="Début ou fin d'un passage à ignorer" aria-label="Marquer la ligne ${i + 1}">✂️</button>` : "";
      return `<div class="cue${i === cur ? " cur" : ""}${sk ? " skip" : ""}" data-cue="${i}"><time>${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}</time><div><span lang="th">${esc(c.text)}</span>${sk ? ` <small class="muted">🚫 ${esc(sk.name)}</small>` : ""}${trHTML(c)}</div>${cut}${pin}</div>`;
    }).join("") : '<p class="muted">La transcription apparaîtra ici.</p>';
    return;
  }
  const words = Object.keys(unknown);
  el.innerHTML = words.length ? `<div class="row" style="margin-bottom:6px"><button class="claude" data-act="copy">🤖 Copier la demande pour Claude (${Math.min(25, words.length)})</button><button class="sec" data-act="clear">Vider</button></div>
    <p class="muted">Colle la réponse dans le constructeur (« Coller la réponse de Claude et importer »), exporte ton lexique, puis reviens ici.</p>` +
    words.map(w => `<div class="unkrow"><div><span lang="th" style="font-size:20px">${esc(w)}</span><br><span class="muted">${esc(unknown[w])}</span></div><button class="sec" data-del="${esc(w)}" aria-label="Retirer">✕</button></div>`).join("")
    : '<p class="muted">Clique sur un mot souligné en rouge, puis ajoute-le à cette liste.</p>';
}
function saveUnknown() { if (!store.set("thai_video_unknown", unknown)) toast("Mémoire du navigateur pleine : la liste ne sera pas gardée."); }
function pruneUnknown() { Object.keys(unknown).forEach(w => { if (index.has(w)) delete unknown[w]; }); saveUnknown(); }

function showWord(word, context) {
  selected = { word, context };
  const es = index.get(word), colors = (store.get("thai_grammar_config_v1", {}) || {}).CAT_COLORS || {};
  let h = `<div class="big" lang="th">${esc(word)}</div><div class="row"><button data-act="say">🔊 Écouter</button><button class="sec" data-act="slow">🐢 Lentement</button></div>`;
  if (es) h += es.map(e => entryHTML(e, colors[e.cat])).join("");
  else h += `<div class="entry"><p class="muted">Pas dans ton lexique, ou mal découpé. Tu peux corriger le mot avant de l'ajouter.</p>
      <div class="row" style="margin-top:8px"><input id="fix" lang="th" value="${esc(word)}" style="flex:1;min-width:140px;font-size:20px"><button data-act="add">➕ Ajouter à la liste</button><button class="sec" data-act="ignore">Ignorer (nom propre)</button></div></div>`;
  $("detail").innerHTML = h;
}

// Même demande que celle du constructeur, pour que la réponse s'y importe telle quelle.
const DEFAULT_PROFILE = `FICHE D'APPRENTISSAGE
- Francophone, apprend le thaï.
- Réponds en français, en tutoyant, de façon concise, avec des exemples.
- Tout ce que tu proposes est « proposé » : seul mon prof valide.
- Catégories de mon outil : Sujet, Négation, Marqueur, Temps, Connecteur, Verbe (Transitif), Verbe (Intransitif), Nom, Adjectif, Adverbe, Particule, Particule finale, Classificateur, Quantificateur, Démonstratif.`;
function buildPrompt(words) {
  const p = raw("thai_profile_text_v1");
  const list = words.map(w => `${w} : pas encore dans mon lexique\n   contexte lu : « ${unknown[w]} »`).join("\n");
  return `${p.trim() ? p : DEFAULT_PROFILE}

DEMANDE : prépare l'entrée de lexique pour ${words.length > 1 ? "ces mots" : "ce mot"} :
${list}

Réponds UNIQUEMENT avec un tableau JSON dans un bloc de code (rien après), un objet par mot, au format enrichi :
[{"thai": "...", "rom": "...", "sens": "...", "court": "...", "cat": "...", "theme": "...", "type": "mot", "note": "...", "modifiedAt": ${Date.now()}}]
- sens : développé (décomposition ou étymologie, nuances, exemple d'usage dans la phrase, registre).
- court : le sens à afficher dans mes phrases, 1 à 3 sens séparés par « / ».
- cat : une des catégories de mon outil (liste ci-dessus).
- Les sous-titres peuvent contenir des erreurs : si un mot paraît mal transcrit ou mal découpé, signale-le dans "note".`;
}
function copyText(text, ok) {
  const fallback = () => {
    const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
    const done = document.execCommand("copy"); ta.remove();
    done ? toast(ok) : prompt("Copie impossible automatiquement. Copie ce texte :", text);
  };
  navigator.clipboard ? navigator.clipboard.writeText(text).then(() => toast(ok), fallback) : fallback();
}

// ---------- Voix : fichiers audio_thai du constructeur, puis voix de l'appareil, puis Google ----------
// Fonctionne que le dossier soit publié en « video/ » ou en « video-thai/video/ ».
const AUDIO_DIR = new URL(location.pathname.replace(/(video-thai\/)?video\/[^\/]*$/, "constructeur/audio_thai/"), location.href).href;
let voiceAudio = null, voices = [], voiceToken = 0;
const loadVoices = () => voices = window.speechSynthesis ? speechSynthesis.getVoices().filter(v => /^th([-_]|$)/i.test(v.lang)) : [];
if (window.speechSynthesis) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }
async function say(text, slow) {
  const my = ++voiceToken;
  if (voiceAudio) voiceAudio.pause();
  if (window.speechSynthesis) speechSynthesis.cancel();
  if (ready) player.pauseVideo();
  const prefs = Object.assign({ voice: "", rate: 0.85 }, store.get("thai_tts_v1", {}));
  const name = encodeURIComponent(text.replace(/[\\/*?:"<>|]/g, "").trim().slice(0, 100));
  for (const ext of ["mp3", "wav"]) {
    const url = AUDIO_DIR + name + "." + ext;
    let ok = false;
    try { ok = (await fetch(url, { method: "HEAD" })).ok; } catch (e) {}
    if (my !== voiceToken) return;
    if (ok) { voiceAudio = new Audio(url); voiceAudio.playbackRate = slow ? 0.7 : 1; voiceAudio.play().catch(() => toast("Lecture bloquée : touche à nouveau le bouton.")); return; }
  }
  const rate = slow ? Math.min(0.6, prefs.rate) : prefs.rate;
  if (voices.length || /android/i.test(navigator.userAgent)) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "th-TH"; u.rate = rate;
    const v = voices.find(x => x.name === prefs.voice) || voices.find(x => x.localService) || voices[0];
    if (v) u.voice = v;
    speechSynthesis.speak(u); return;
  }
  voiceAudio = new Audio("https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=th&ttsspeed=" + (slow ? "0.3" : "1") + "&q=" + encodeURIComponent(text.slice(0, 190)));
  voiceAudio.play().catch(() => toast("Aucune voix thaï disponible sur cet appareil."));
}

// ---------- Lecteur YouTube ----------
let player = null, ready = false, stopAt = null;
function parseId(u) {
  u = u.trim();
  const m = u.match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : /^[\w-]{11}$/.test(u) ? u : "";
}
function youTubeAPI() {
  return new Promise((res, rej) => {
    if (window.YT && YT.Player) return res();
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; s.onerror = () => { s.remove(); rej(); };
    document.head.appendChild(s);
  });
}
// ---------- Bibliothèque : une fiche par vidéo dans la base propre à ce lecteur ----------
const vKey = id => "video:" + id;
const getVideo = id => ownDB("readonly", s => s.get(vKey(id)));
const putVideo = v => ownDB("readwrite", s => s.put(v, vKey(v.id)));
const allVideos = () => ownDB("readonly", s => s.getAll(IDBKeyRange.bound("video:", "video:\uffff")));
function saveVideo() {
  if (!videoId || !cues.length) return;
  const rec = { ...info, id: videoId, title, renamed, subs: appliedSubs, offset, tr, summary, skips, total: activeCount(), done: activeCount() - missing().length, updated: Date.now() };
  store.set("thai_video_last", videoId);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  return putVideo(rec).catch(() => toast("Enregistrement impossible : ce navigateur refuse le stockage (navigation privée ou disque plein ?)."));
}
// Reprend les vidéos enregistrées par la version précédente ; l'ancienne copie n'est effacée qu'après écriture.
async function migrate() {
  let keys = [];
  try { keys = Object.keys(localStorage).filter(k => k.startsWith("thai_video_v_")); } catch (e) {}
  for (const k of keys) {
    const id = k.slice("thai_video_v_".length), old = store.get(k, null);
    try {
      if (old && old.subs && !(await getVideo(id))) {
        const list = parseSubs(old.subs), t = old.tr || {};
        await putVideo({ id, title: "", renamed: false, subs: old.subs, offset: old.offset || 0, tr: t, summary: old.summary || "", total: list.length, done: list.filter(c => t[cueKey(c)]).length, updated: Date.now() });
      }
      localStorage.removeItem(k);
    } catch (e) {}
  }
}
// YouTube ne donne le titre qu'une fois la vidéo prête.
function fetchTitle() {
  if (!ready || (title && info.channel) || !player.getVideoData) return;
  const d = player.getVideoData();
  if (!d || d.video_id !== videoId) return;
  let changed = false;
  if (!title && d.title) { title = d.title; changed = true; }
  if (!info.channel && d.author) { info.channel = d.author; changed = true; }
  if (changed) saveVideo();
}
let loadToken = 0;
async function loadVideo(id) {
  const my = ++loadToken;
  let saved = null;
  try { saved = await getVideo(id); } catch (e) { toast("La bibliothèque est illisible dans ce navigateur."); }
  if (my !== loadToken) return;
  // Sous-titres collés avant d'avoir chargé une vidéo : on les garde pour elle.
  const keep = !saved && !videoId && cues.length;
  videoId = id; stopAt = null; undo = [];
  title = (saved && saved.title) || ""; renamed = !!(saved && saved.renamed);
  info = { channel: (saved && saved.channel) || "", folder: (saved && saved.folder) || "", folderAt: (saved && saved.folderAt) || 0,
    pos: saved ? saved.pos || saved.updated : Date.now(), posAt: (saved && saved.posAt) || 0 };
  if (!keep) {
    $("subs").value = saved ? saved.subs : ""; offset = saved ? saved.offset : 0;
    tr = (saved && saved.tr) || {}; summary = (saved && saved.summary) || ""; skips = cleanSkips(saved && saved.skips);
  }
  pending = null; freePass = null;
  $("transwer").value = ""; $("trmanual").hidden = true;
  applySubs(false); store.set("thai_video_last", id);
  if (keep) saveVideo();
  try { await youTubeAPI(); } catch (e) { toast("YouTube est inaccessible. Vérifie la connexion."); return; }
  if (player) { player.cueVideoById(id); return; }
  $("player-box").innerHTML = '<div id="yt"></div>';
  player = new YT.Player("yt", {
    videoId: id, playerVars: { playsinline: 1, rel: 0, cc_load_policy: 0 },
    events: {
      onReady: () => { ready = true; player.setPlaybackRate(+$("speed").value); },
      onError: e => toast("YouTube ne peut pas lire cette vidéo ici (code " + e.data + ").")
    }
  });
}
function applySubs(announce) {
  appliedSubs = $("subs").value;
  cues = parseSubs(appliedSubs); cur = -1; stopAt = null;
  $("offset").textContent = offset.toLocaleString("fr") + " s";
  $("subsbox").open = !cues.length;
  renderSub(); renderList();
  if (announce) toast(cues.length ? `${cues.length} lignes de sous-titres.` : "Aucune ligne thaïe avec un temps n'a été reconnue.");
}
function setCur(i) {
  if (i === cur) return;
  cur = i; renderSub();
  if (tab !== "t") return;
  const list = $("list"); list.querySelector(".cue.cur")?.classList.remove("cur");
  const el = list.querySelector(`[data-cue="${i}"]`);
  if (el) { el.classList.add("cur"); list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3; }
}
const needSubs = () => { toast("Il manque les sous-titres : colle la transcription dans « Sous-titres thaïs », puis « Utiliser ces sous-titres »."); $("subsbox").open = true; $("subsbox").scrollIntoView({ behavior: "smooth", block: "nearest" }); };
function goTo(i) {
  if (!cues.length) return needSubs();
  i = Math.max(0, Math.min(cues.length - 1, i));
  setCur(i);
  stopAt = i; freePass = passageAt(cues[i].start) || null;
  if (ready) { player.seekTo(Math.max(0, cues[i].start + offset), true); player.playVideo(); }
}
function tick() {
  fetchTitle();
  if (!ready || !cues.length || !player.getCurrentTime) return;
  const t = player.getCurrentTime() - offset, playing = player.getPlayerState() === 1;
  // Passage marqué : on saute directement à sa fin (sauf si tu viens de choisir une de ses lignes).
  const pass = passageAt(t);
  if (!pass) freePass = null;
  else if (playing && opts.skipauto && pass !== freePass) { stopAt = null; player.seekTo(pass.b + offset, true); return; }
  // Fin de la phrase suivie : pause ou boucle.
  if (playing && stopAt !== null && cues[stopAt]) {
    const c = cues[stopAt];
    if (t >= c.end - 0.12 && t < c.end + 0.8) {
      if (opts.loop) { player.seekTo(Math.max(0, c.start + offset), true); return; }
      if (opts.autopause) { player.pauseVideo(); stopAt = null; return; }
    }
    if (t >= c.start - 1 && t < c.end - 0.12) { setCur(stopAt); return; }
  }
  let i = -1;
  for (let k = 0; k < cues.length && cues[k].start <= t + 0.05; k++) i = k;
  if (i >= 0 && t > cues[i].end + 1.5) i = -1;
  if (playing) { stopAt = i >= 0 && t < cues[i].end - 0.12 ? i : null; if (i >= 0) setCur(i); }
  else if (i >= 0 && cur < 0) setCur(i);
}
setInterval(tick, 100);

// ---------- Page « Mes vidéos » ----------
let library = [], view = "*"; // "*" : toutes ; "" : sans dossier ; sinon nom du dossier
const picked = new Set();
// Les dossiers vides sont gardés à part ; ceux des vidéos s'ajoutent d'eux-mêmes.
const folderNames = () => [...new Set([...store.get("thai_video_folders", []), ...library.map(v => v.folder).filter(Boolean)])].sort((a, b) => a.localeCompare(b, "fr"));
const saveFolders = list => store.set("thai_video_folders", [...new Set(list.filter(Boolean))]);
// Un nom qui ne diffère que par les majuscules ou les accents désigne le même dossier.
const sameFolder = n => folderNames().find(f => plain(f) === plain(n)) || n;
function askFolder(def) {
  const n = (prompt("Nom du dossier :", def || "") || "").trim().slice(0, 60);
  return n ? sameFolder(n) : "";
}
// Dans un dossier, les vidéos suivent leur ordre d'ajout, modifiable avec ▲ ▼.
const byPos = (a, b) => (a.pos - b.pos) || a.id.localeCompare(b.id);
const ordered = folder => library.filter(v => v.folder === folder).sort(byPos);
async function storePlace(v) {
  if (v.id === videoId) Object.assign(info, { folder: v.folder || "", folderAt: v.folderAt || 0, pos: v.pos, posAt: v.posAt || 0 });
  await putVideo(v);
}
async function moveVideos(list, folder) {
  if (folder) saveFolders([...folderNames(), folder]);
  const now = Date.now();
  // Les vidéos qui arrivent se placent à la fin, en gardant leur ordre entre elles.
  let i = 0;
  for (const v of [...list].sort(byPos)) {
    if ((v.folder || "") !== folder) { v.pos = now + i++; v.posAt = now; }
    v.folder = folder; v.folderAt = now;
    await storePlace(v);
  }
}
async function shiftVideo(v, step) {
  const list = ordered(v.folder), i = list.indexOf(v), j = i + step;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  const base = Math.min(...list.map(x => x.pos)), now = Date.now();
  for (let k = 0; k < list.length; k++) { list[k].pos = base + k; list[k].posAt = now; await storePlace(list[k]); }
}
// Lien de la chaîne, un par dossier : { nom: { url, at } } (url vide : lien retiré).
const folderLinks = () => store.get("thai_video_links", {});
function setLink(folder, url) { store.set("thai_video_links", Object.assign(folderLinks(), { [folder]: { url, at: Date.now() } })); }
const linkOf = folder => { const l = folderLinks(); return Object.prototype.hasOwnProperty.call(l, folder) ? cleanLink(l[folder].url) || "" : ""; };
// Seules les adresses YouTube sont acceptées ; « @nom » est complété. null : adresse refusée.
function cleanLink(text) {
  let t = String(text || "").trim();
  if (!t) return "";
  if (t[0] === "@") t = "https://www.youtube.com/" + t;
  else if (!/^https?:\/\//i.test(t)) t = "https://" + t;
  try {
    const u = new URL(t);
    if (!/^((www|m|music)\.)?youtube\.com$|^youtu\.be$/i.test(u.hostname) || u.pathname === "/") return null;
    u.protocol = "https:";
    return u.href;
  } catch (e) { return null; }
}
const move = (list, folder) => moveVideos(list, folder).then(renderLibrary, () => toast("Classement impossible : le navigateur refuse l'enregistrement."));
function folderOptions(v) {
  const names = folderNames(), ch = v && v.channel;
  return (v ? "" : '<option value="-">Ranger dans…</option>') +
    `<option value="f:"${v && !v.folder ? " selected" : ""}>Sans dossier</option>` +
    names.map(n => `<option value="f:${esc(n)}"${v && v.folder === n ? " selected" : ""}>📁 ${esc(n)}</option>`).join("") +
    (ch && !names.some(n => plain(n) === plain(ch)) ? `<option value="f:${esc(ch)}">➕ ${esc(ch)} (nom de la chaîne)</option>` : "") +
    '<option value="new">➕ Nouveau dossier…</option>';
}
function renderFolders() {
  const names = folderNames();
  if (view !== "*" && view && !names.includes(view)) view = "*";
  const chip = (key, label, n) => `<button class="${view === key ? "on" : "sec"}" data-view="${esc(key)}">${esc(label)} (${n})</button>`;
  $("folders").innerHTML = chip("*", "Toutes", library.length) + chip("", "Sans dossier", library.filter(v => !v.folder).length) +
    names.map(n => chip(n, "📁 " + n, library.filter(v => v.folder === n).length)).join("");
  const inFolder = view !== "*" && view, link = inFolder ? linkOf(view) : "";
  $("foldertools").innerHTML = (link ? `<a class="btn" href="${esc(link)}" target="_blank" rel="noopener">🔗 Ouvrir la chaîne</a>` : "") +
    '<button class="sec" data-f="new">➕ Nouveau dossier</button>' +
    (inFolder ? `<button class="sec" data-f="link">${link ? "✏️ Modifier le lien" : "🔗 Ajouter le lien de la chaîne"}</button><button class="sec" data-f="rename">✏️ Renommer ce dossier</button><button class="sec" data-f="delete">🗑️ Supprimer ce dossier</button>` : "");
  $("selbar").hidden = !picked.size;
  $("selcount").textContent = picked.size + " sélectionnée(s)";
  $("selmove").innerHTML = folderOptions(null);
}
const plain = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const nameOf = v => v.title || "Vidéo " + v.id;
async function openLibrary() {
  if (ready) player.pauseVideo();
  try {
    library = (await allVideos()).sort((a, b) => b.updated - a.updated);
    // Fiches enregistrées avant l'ordre manuel : on fige leur position une fois pour toutes.
    for (const v of library) if (!v.pos) { v.pos = v.updated; await putVideo(v); }
  }
  catch (e) { return toast("La bibliothèque est illisible dans ce navigateur."); }
  $("lib").hidden = false; document.querySelector("main").hidden = true;
  picked.clear();
  renderLibrary();
}
function closeLibrary() { $("lib").hidden = true; document.querySelector("main").hidden = false; }
function renderLibrary() {
  renderFolders(); renderRecur();
  const q = plain($("libsearch").value);
  // Une recherche porte sur le dossier affiché, titre et chaîne.
  const inFolder = view !== "*" && view, all = inFolder ? ordered(view) : library;
  const list = all.filter(v => (view === "*" || (v.folder || "") === view) && plain(nameOf(v) + " " + (v.channel || "")).includes(q));
  $("libstate").textContent = library.length ? `${library.length} vidéo(s) enregistrée(s) sur cet appareil. Exporte de temps en temps pour garder une copie de secours.` : "Aucune vidéo enregistrée. Charge une vidéo et ses sous-titres : elle apparaîtra ici.";
  $("libgrid").innerHTML = list.map(v => `<div class="card vid" data-id="${esc(v.id)}">
    <img src="https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg" alt="" loading="lazy" data-do="open">
    <label><input type="checkbox" data-pick${picked.has(v.id) ? " checked" : ""}><b>${inFolder ? all.indexOf(v) + 1 + ". " : ""}${esc(nameOf(v))}</b></label>
    ${v.channel ? `<span class="muted">${esc(v.channel)}</span>` : ""}
    <select data-folder aria-label="Dossier">${folderOptions(v)}</select>
    <span class="muted">Traduction : ${v.done || 0} / ${v.total || 0} lignes<br>Modifiée le ${new Date(v.updated).toLocaleDateString("fr-CH")}</span>
    ${inFolder && !q ? `<div class="row"><button class="sec" data-do="up" aria-label="Placer plus tôt" title="Placer plus tôt"${all.indexOf(v) ? "" : " disabled"}>▲</button><button class="sec" data-do="down" aria-label="Placer plus tard" title="Placer plus tard"${all.indexOf(v) < all.length - 1 ? "" : " disabled"}>▼</button></div>` : ""}
    <div class="row"><button data-do="open">▶ Ouvrir</button><button class="sec" data-do="rename">✏️ Renommer</button><button class="sec" data-do="delete" aria-label="Supprimer">🗑️</button></div>
  </div>`).join("");
}
$("libgrid").onchange = e => {
  const card = e.target.closest("[data-id]"); if (!card) return;
  const v = library.find(x => x.id === card.dataset.id); if (!v) return;
  if (e.target.matches("[data-pick]")) { e.target.checked ? picked.add(v.id) : picked.delete(v.id); return renderFolders(); }
  const val = e.target.value, name = val === "new" ? askFolder(v.channel) : sameFolder(val.slice(2));
  if (val === "new" && !name) return renderLibrary();
  move([v], name);
};
$("selmove").onchange = e => {
  const val = e.target.value, name = val === "new" ? askFolder() : val.slice(2);
  if (val === "-" || (val === "new" && !name)) return renderLibrary();
  const list = library.filter(v => picked.has(v.id)); picked.clear(); move(list, name);
};
$("selnone").onclick = () => { picked.clear(); renderLibrary(); };
$("folders").onclick = e => { const b = e.target.closest("[data-view]"); if (b) { view = b.dataset.view; picked.clear(); renderLibrary(); } };
$("foldertools").onclick = async e => {
  const what = e.target.closest("[data-f]")?.dataset.f; if (!what) return;
  const inside = library.filter(v => v.folder === view), old = view;
  if (what === "new") { const n = askFolder(); if (n) { saveFolders([...folderNames(), n]); view = n; renderLibrary(); } }
  if (what === "link") {
    const n = prompt("Adresse de la chaîne YouTube (ou @nom). Laisse vide pour retirer le lien :", linkOf(old)); if (n === null) return;
    const url = cleanLink(n);
    if (url === null) return toast("Colle l'adresse d'une chaîne YouTube, par exemple https://www.youtube.com/@nom");
    saveFolders([...folderNames(), old]); setLink(old, url); renderLibrary();
  }
  if (what === "rename") {
    const n = (prompt("Nouveau nom du dossier :", old) || "").trim().slice(0, 60); if (!n || n === old) return;
    const target = folderNames().find(f => f !== old && plain(f) === plain(n)) || n;
    const link = linkOf(old);
    await moveVideos(inside, target); saveFolders([...folderNames().filter(f => f !== old), target]);
    if (link && !linkOf(target)) setLink(target, link);
    setLink(old, ""); view = target; renderLibrary();
  }
  if (what === "delete" && confirm(`Supprimer le dossier « ${old} » ? Ses ${inside.length} vidéo(s) sont conservées, sans dossier.`)) {
    await moveVideos(inside, ""); saveFolders(folderNames().filter(f => f !== old)); setLink(old, ""); view = "*"; renderLibrary();
  }
};
$("libgrid").onclick = async e => {
  const what = e.target.closest("[data-do]")?.dataset.do; if (!what) return;
  const v = library.find(x => x.id === e.target.closest("[data-id]").dataset.id); if (!v) return;
  if (what === "up" || what === "down") {
    try { await shiftVideo(v, what === "up" ? -1 : 1); } catch (e) { toast("Classement impossible : le navigateur refuse l'enregistrement."); }
    return renderLibrary();
  }
  if (what === "open") { closeLibrary(); $("url").value = "https://www.youtube.com/watch?v=" + v.id; return loadVideo(v.id); }
  if (what === "rename") {
    const n = prompt("Nouveau titre :", nameOf(v)); if (!n || !n.trim()) return;
    v.title = n.trim(); v.renamed = true;
    if (v.id === videoId) { title = v.title; renamed = true; }
    await putVideo(v); renderLibrary();
  }
  if (what === "delete" && confirm(`Supprimer « ${nameOf(v)} » avec ses sous-titres et ses traductions ?`)) {
    await ownDB("readwrite", s => s.delete(vKey(v.id)));
    library = library.filter(x => x.id !== v.id); picked.delete(v.id);
    if (v.id === videoId) { $("subs").value = ""; tr = {}; summary = ""; offset = 0; skips = []; applySubs(false); }
    if (store.get("thai_video_last", "") === v.id) store.set("thai_video_last", "");
    renderLibrary();
  }
};
async function exportLibrary() {
  const videos = await allVideos();
  if (!videos.length) return toast("Rien à exporter pour l'instant.");
  const data = { app: "thai_video", version: 1, exportedAt: new Date().toISOString(), videos, unknown, ignored: [...ignored], folders: store.get("thai_video_folders", []), links: folderLinks() };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  a.download = "videos_thai_" + new Date().toISOString().slice(0, 10) + ".json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast(`${videos.length} vidéo(s) exportée(s) dans tes téléchargements.`);
}
// Fusionne sans rien effacer : la version la plus récente l'emporte, les traductions des deux sont réunies.
async function importLibrary(file) {
  let d;
  try { d = JSON.parse(await file.text()); } catch (e) { d = null; }
  if (!d || d.app !== "thai_video" || !Array.isArray(d.videos)) return toast("Ce fichier n'est pas un export de « Mes vidéos ».");
  let added = 0, merged = 0;
  try {
    for (const v of d.videos) {
      if (!v || !/^[\w-]{11}$/.test(v.id) || typeof v.subs !== "string") continue;
      const old = await getVideo(v.id);
      const [first, last] = old && old.updated > v.updated ? [v, old] : [old, v];
      const rec = Object.assign({}, first, last, { tr: Object.assign({}, first && first.tr, last.tr) });
      rec.title = last.title || (first && first.title) || "";
      rec.summary = last.summary || (first && first.summary) || "";
      rec.channel = last.channel || (first && first.channel) || "";
      // Le classement le plus récent l'emporte, indépendamment du reste de la fiche.
      const filed = old && (old.folderAt || 0) >= (v.folderAt || 0) ? old : v;
      rec.folder = String(filed.folder || ""); rec.folderAt = filed.folderAt || 0;
      const placed = old && (old.posAt || 0) >= (v.posAt || 0) ? old : v;
      rec.pos = Number(placed.pos) || Number(placed.updated) || Date.now(); rec.posAt = placed.posAt || 0;
      const list = parseSubs(rec.subs);
      rec.skips = cleanSkips(rec.skips);
      const open = list.filter(c => !rec.skips.some(p => c.start >= p.a - 0.01 && c.start < p.b - 0.01));
      rec.total = open.length; rec.done = open.filter(c => rec.tr[cueKey(c)]).length;
      await putVideo(rec); old ? merged++ : added++;
    }
  } catch (e) { return toast("L'import s'est interrompu : le navigateur refuse l'enregistrement."); }
  unknown = Object.assign({}, d.unknown, unknown); (d.ignored || []).forEach(w => ignored.add(w));
  store.set("thai_video_ignored", [...ignored]); pruneUnknown(); renderList();
  if (Array.isArray(d.folders)) saveFolders([...store.get("thai_video_folders", []), ...d.folders.filter(f => typeof f === "string")]);
  const links = folderLinks();
  for (const [name, l] of Object.entries(d.links || {})) {
    if (name === "__proto__" || !l || cleanLink(l.url) === null) continue;
    if (!Object.prototype.hasOwnProperty.call(links, name) || (links[name].at || 0) < (l.at || 0)) links[name] = { url: cleanLink(l.url), at: l.at || 0 };
  }
  store.set("thai_video_links", links);
  if (videoId && d.videos.some(v => v && v.id === videoId)) await loadVideo(videoId);
  await openLibrary();
  toast(`${added} vidéo(s) ajoutée(s), ${merged} fusionnée(s).`);
}
$("openlib").onclick = () => $("lib").hidden ? openLibrary() : closeLibrary();
$("libclose").onclick = closeLibrary;
$("libsearch").oninput = renderLibrary;
$("libexport").onclick = () => exportLibrary().catch(() => toast("Export impossible dans ce navigateur."));
$("libimport").onchange = async e => { const f = e.target.files[0]; if (f) await importLibrary(f); e.target.value = ""; };

// ---------- Commandes ----------
function toggleBtns() {
  [["t-rom", "rom"], ["t-sens", "sens"], ["t-blur", "blur"], ["t-fr", "fr"], ["autopause", "autopause"], ["loop", "loop"]].forEach(([id, k]) => { $(id).className = opts[k] ? "on" : "sec"; $(id).setAttribute("aria-pressed", opts[k]); });
}
[["t-rom", "rom"], ["t-sens", "sens"], ["t-blur", "blur"], ["t-fr", "fr"], ["autopause", "autopause"], ["loop", "loop"]].forEach(([id, k]) => $(id).onclick = () => {
  opts[k] = !opts[k]; store.set("thai_video_opts", opts); toggleBtns(); renderSub(); if (k === "fr") renderList();
});
$("load").onclick = () => { const id = parseId($("url").value); if (id) closeLibrary(); id ? loadVideo(id) : toast("Je ne reconnais pas ce lien YouTube."); };
$("url").onkeydown = e => { if (e.key === "Enter") $("load").click(); };
$("apply").onclick = () => { const before = cues; undo = []; applySubs(true); if (cues.length) { carryTranslations(before); const n = carryEdited(before); saveVideo(); renderSub(); renderList(); if (n) toast(`${n} traduction(s) gardée(s) et marquée(s) « à vérifier ».`); } };
$("trans").onclick = e => { const b = e.target.closest("[data-keep],[data-retr]"); if (b) fixTr(b); };
$("t-time").onclick = () => { timing = !timing; renderList(); };
$("undo").onclick = undoTiming;
$("endnext").onchange = () => { opts.endnext = $("endnext").checked; store.set("thai_video_opts", opts); };
$("subfile").onchange = async e => { const f = e.target.files[0]; if (f) { $("subs").value = await f.text(); $("apply").click(); } e.target.value = ""; };
$("lexfiles").onchange = async e => { await importLexFiles([...e.target.files]); e.target.value = ""; };
$("prev").onclick = () => goTo(stepFrom(cur, -1));
$("next").onclick = () => goTo(stepFrom(cur, 1));
$("t-mark").onclick = () => { marking = !marking; pending = null; renderList(); };
$("skipauto").onchange = () => { opts.skipauto = $("skipauto").checked; store.set("thai_video_opts", opts); };
$("markbox").onclick = e => { const b = e.target.closest("[data-mk]"); if (b) markAction(b.dataset.mk); };
$("replay").onclick = () => goTo(cur < 0 ? 0 : cur);
$("play").onclick = () => { if (!ready) return; if (player.getPlayerState() === 1) player.pauseVideo(); else { if (cur >= 0 && player.getCurrentTime() - offset < cues[cur].end - 0.2) stopAt = cur; player.playVideo(); } };
$("speed").onchange = () => ready && player.setPlaybackRate(+$("speed").value);
const shift = d => { offset = Math.round((offset + d) * 10) / 10; $("offset").textContent = offset.toLocaleString("fr") + " s"; saveVideo(); };
$("om").onclick = () => shift(-0.5); $("op").onclick = () => shift(0.5);
$("trcopy").onclick = () => copyText(translatePrompt(), "Demande copiée. Colle-la dans Claude, puis reviens avec « Coller la réponse ».");
// Le presse-papiers peut être refusé (surtout sur tablette) : une zone de collage reste alors disponible.
$("trpaste").onclick = async () => {
  let t = "";
  try { t = await navigator.clipboard.readText(); } catch (e) {}
  if (t.includes('"phrases"')) importTranslation(t);
  else { $("trmanual").hidden = false; $("transwer").focus(); }
};
$("trimport").onclick = () => importTranslation($("transwer").value);
$("explain").onclick = () => {
  if (!cues.length) return needSubs();
  if (cur < 0) return toast("Choisis d'abord une phrase.");
  if (ready) player.pauseVideo();
  copyText(explainPrompt(), "Demande copiée. Colle-la dans Claude.");
};
$("tab-t").onclick = () => { tab = "t"; renderList(); };
$("tab-u").onclick = () => { tab = "u"; renderList(); };
$("sub").onclick = e => {
  if (opts.blur && $("sub").classList.contains("hidden-th")) { $("sub").classList.remove("hidden-th"); return; }
  const w = e.target.closest(".w"); if (!w) return;
  const c = cues[+w.dataset.c], t = tokensOf(c)[+w.dataset.i];
  if (ready) player.pauseVideo();
  showWord(t.t, c.text); renderSub();
};
$("list").onclick = e => {
  const fix = e.target.closest("[data-keep],[data-retr]"); if (fix) return fixTr(fix);
  const pin = e.target.closest("[data-pin]"); if (pin) return retime(+pin.dataset.pin);
  const pe = e.target.closest("[data-pinend]"); if (pe) return retimeEnd(+pe.dataset.pinend);
  const mk = e.target.closest("[data-mark]"); if (mk) return markCue(+mk.dataset.mark);
  const c = e.target.closest("[data-cue]"); if (c) return goTo(+c.dataset.cue);
  const del = e.target.closest("[data-del]"); if (del) { delete unknown[del.dataset.del]; saveUnknown(); return renderList(); }
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "copy") { const w = Object.keys(unknown).slice(0, 25); copyText(buildPrompt(w), `Demande copiée (mots : ${w.length}). Colle-la dans Claude.`); }
  if (act === "clear" && confirm("Vider la liste des mots inconnus ?")) { unknown = {}; saveUnknown(); renderList(); }
};
$("detail").onclick = e => {
  const act = e.target.closest("[data-act]")?.dataset.act; if (!act || !selected) return;
  const { word, context } = selected;
  if (act === "say" || act === "slow") say(word, act === "slow");
  if (act === "add") {
    const w = normThai($("fix").value).trim();
    if (!THAI_RE.test(w)) return toast("Écris un mot en thaï.");
    if (index.has(w)) { toast("Ce mot est déjà dans ton lexique."); return showWord(w, context); }
    unknown[w] = context; saveUnknown(); renderList(); toast("Ajouté à la liste.");
  }
  if (act === "ignore") { ignored.add(word); store.set("thai_video_ignored", [...ignored]); delete unknown[word]; saveUnknown(); renderSub(); renderList(); toast("Ce mot ne sera plus souligné."); }
};
document.addEventListener("keydown", e => {
  if (!$("lib").hidden || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
  const id = { a: "prev", s: "replay", d: "next", " ": "play" }[e.key.toLowerCase()];
  if (id) { e.preventDefault(); $(id).click(); }
});
// Au retour depuis le constructeur, relit le lexique.
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadLexicon(); });

// ---------- Mots qui reviennent d'une vidéo à l'autre ----------
const recur = Object.assign({ words: 3, exprs: 2, seq: 3, scope: "*", showKnown: false,
  hide: ["Sujet", "Particule", "Particule finale", "Négation", "Marqueur", "Classificateur", "Démonstratif"] }, store.get("thai_video_recur", {}));
let known = new Set(store.get("thai_video_known", []));
const recurCache = new Map();
const saveRecur = () => store.set("thai_video_recur", recur);
// Mots autour desquels on cherche des modèles : pas les sujets, particules finales, classificateurs, démonstratifs.
const ANCHOR_SKIP = new Set(["Sujet", "Particule finale", "Classificateur", "Démonstratif"]);
const baseCat = c => String(c || "").replace(/\s*\(.*\)/, "").trim();
const bump = (m, k, c, init) => { let r = m.get(k); if (!r) m.set(k, r = Object.assign({ n: 0, at: c.start, text: c.text }, init)); r.n++; return r; };
// Dans une suite de mots du lexique (sans coupure), relève les séquences de 2 à 4 mots et les modèles « mot + n'importe quel mot ».
function scanRun(run, c, seqs, pats) {
  for (let n = 2; n <= 4; n++) for (let i = 0; i + n <= run.length; i++) {
    const part = run.slice(i, i + n);
    bump(seqs, part.map(x => x.k).join(" "), c, { toks: part.map(x => ({ k: x.k, cat: x.e.cat, rom: x.e.rom || "", g: glosses(x.e)[0] || "" })) });
  }
  for (let i = 0; i + 1 < run.length; i++) {
    const a = run[i], b = run[i + 1];
    if (!ANCHOR_SKIP.has(a.e.cat)) { const r = bump(pats, a.k + "|_", c, { anchor: a.k, side: "after", ae: a.e, fill: new Map() }); r.fill.set(b.k, (r.fill.get(b.k) || 0) + 1); }
    if (!ANCHOR_SKIP.has(b.e.cat)) { const r = bump(pats, "_|" + b.k, c, { anchor: b.k, side: "before", ae: b.e, fill: new Map() }); r.fill.set(a.k, (r.fill.get(a.k) || 0) + 1); }
  }
}
// Mots, séquences et modèles d'une vidéo (passages à ignorer exclus), avec la première phrase où chacun apparaît.
function videoWords(v) {
  const sig = (v.updated || 0) + "|" + (v.subs || "").length, hit = recurCache.get(v.id);
  if (hit && hit.sig === sig && hit.index === index) return hit.data;
  const sk = cleanSkips(v.skips), words = new Map(), seqs = new Map(), pats = new Map();
  for (const c of parseSubs(v.subs || "")) {
    if (sk.some(p => c.start >= p.a - 0.01 && c.start < p.b - 0.01)) continue;
    let run = [];
    const flush = () => { if (run.length > 1) scanRun(run, c, seqs, pats); run = []; };
    for (const t of analyze(c.text)) {
      if (t.plain || !t.entries) { flush(); continue; }
      const k = normThai(t.t); bump(words, k, c); run.push({ k, e: t.entries[0] });
    }
    flush();
  }
  const data = { words, seqs, pats };
  recurCache.set(v.id, { sig, index, data });
  return data;
}
const isExpr = a => a.entries.some(e => e.sp);
function recurData() {
  const vids = library.filter(v => v.subs && (recur.scope === "*" || (v.folder || "") === recur.scope));
  const words = new Map(), seqs = new Map(), pats = new Map();
  const add = (m, k, r, init) => { let a = m.get(k); if (!a) m.set(k, a = Object.assign({ k, n: 0, vids: [] }, init(r))); a.n += r.n; a.vids.push({ v: r.v, at: r.at, text: r.text, n: r.n }); return a; };
  for (const v of vids) {
    const d = videoWords(v);
    for (const [k, r] of d.words) add(words, k, { ...r, v }, () => ({ entries: index.get(k) || [] }));
    for (const [k, r] of d.seqs) add(seqs, k, { ...r, v }, r => ({ toks: r.toks }));
    for (const [k, r] of d.pats) {
      const a = add(pats, k, { ...r, v }, r => ({ anchor: r.anchor, side: r.side, ae: r.ae, fill: new Map() }));
      r.fill.forEach((n, f) => a.fill.set(f, (a.fill.get(f) || 0) + n));
    }
  }
  return { vids, all: [...words.values()].filter(a => a.entries.length), seqs: [...seqs.values()], pats: [...pats.values()] };
}
const bySize = (a, b) => b.vids.length - a.vids.length || b.n - a.n || String(a.k).localeCompare(String(b.k), "th");
const hidden = cat => recur.hide.includes(cat);
function recurRows() {
  const { vids, all, seqs, pats } = recurData();
  const show = r => recur.showKnown || !known.has(r.k);
  const words = all.filter(a => (isExpr(a) ? a.vids.length >= recur.exprs : a.vids.length >= recur.words && !hidden(a.entries[0].cat)))
    .map(a => { const e = a.entries[0]; return { k: a.k, label: a.k, say: a.k, rom: e.rom || "", sense: glosses(e).slice(0, 2).join(" / "), cls: isExpr(a) ? "ex" : "", kind: isExpr(a) ? "expr" : "word", cat: e.cat, vids: a.vids, n: a.n }; })
    .filter(show).sort(bySize);
  // Séquences : on retire celles qui ne sont que des mots outils, et celles contenues dans une séquence plus longue aussi fréquente.
  const longer = seqs.filter(s => s.vids.length >= recur.seq && s.toks.some(t => !hidden(t.cat)));
  const sq = longer.filter(s => !longer.some(l => l.toks.length > s.toks.length && l.n === s.n && l.vids.length === s.vids.length && (" " + l.k + " ").includes(" " + s.k + " ")))
    .map(s => ({ k: "s:" + s.k, label: s.toks.map(t => t.k).join(" + "), say: s.toks.map(t => t.k).join(""), rom: s.toks.map(t => t.rom).join(" "), sense: s.toks.map(t => t.g).join(" + "), cls: "sq", kind: "seq", cat: "séquence", vids: s.vids, n: s.n }))
    .filter(show).sort(bySize);
  // Modèles : un même mot suivi (ou précédé) de mots variés de même nature, dans plusieurs vidéos.
  const pt = [];
  for (const p of pats) {
    if (p.vids.length < recur.seq) continue;
    const cats = {}; let tot = 0;
    p.fill.forEach((n, f) => { const c = baseCat((index.get(f) || [{}])[0].cat); if (!c || c === "Particule finale") return; cats[c] = (cats[c] || 0) + 1; tot++; });
    const top = Object.entries(cats).sort((a, b) => b[1] - a[1])[0];
    if (!top || tot < 3 || top[1] / tot < 0.6) continue;
    const ex = [...p.fill.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([f, n]) => `${f} (${n}×)`).join(", ");
    const slot = `[${top[0].toLowerCase()}]`;
    pt.push({ k: "p:" + p.k, label: p.side === "after" ? `${p.anchor} + ${slot}` : `${slot} + ${p.anchor}`, say: p.anchor, rom: p.ae.rom || "", sense: `${glosses(p.ae)[0] || ""} · avec : ${ex}`, cls: "sq", kind: "modèle", cat: "modèle", vids: p.vids, n: p.n });
  }
  const pat = pt.filter(show).sort(bySize);
  return { vids, all, words, sq, pat };
}
function rowHTML(r) {
  const isK = known.has(r.k);
  return `<div class="rw" data-k="${esc(r.k)}" data-say="${esc(r.say)}"><div class="rh"><b class="th" lang="th">${esc(r.label)}</b>
    <span class="rs"><b>${esc(r.rom)}</b> : ${esc(r.sense)}</span>
    <span class="badge ${r.cls}">${r.vids.length} vidéos · ${r.n}×</span>
    <button class="sec" data-r="say" aria-label="Écouter">🔊</button>
    <button class="sec" data-r="know">${isK ? "↩ À revoir" : "✓ Je connais"}</button></div>
    <details><summary class="muted">Voir où</summary>${r.vids.map(x => `<button class="sec" data-r="open" data-v="${esc(x.v.id)}" data-at="${x.at}"><span class="muted">▶ ${esc(nameOf(x.v))} · ${mmss(x.at)}</span><br><span lang="th">${esc(x.text)}</span></button>`).join("")}</details></div>`;
}
function renderRecur() {
  if (!$("recur").open) return;
  $("r-scope").innerHTML = `<option value="*">toutes les vidéos</option>` + folderNames().map(f => `<option value="${esc(f)}"${recur.scope === f ? " selected" : ""}>dossier « ${esc(f)} »</option>`).join("");
  if (!folderNames().includes(recur.scope)) recur.scope = "*";
  $("r-scope").value = recur.scope;
  $("r-words").value = recur.words; $("r-exprs").value = recur.exprs; $("r-seq").value = recur.seq; $("r-known").checked = recur.showKnown;
  $("r-wv").textContent = recur.words; $("r-ev").textContent = recur.exprs; $("r-sv").textContent = recur.seq;
  if (!index.size) { $("r-state").textContent = "Aucun lexique trouvé : ouvre le constructeur une fois, puis reviens ici."; $("r-list").innerHTML = ""; $("r-cats").innerHTML = ""; return; }
  const { vids, all, words, sq, pat } = recurRows();
  const cats = {}; all.filter(a => !isExpr(a)).forEach(a => { const c = a.entries[0].cat; cats[c] = (cats[c] || 0) + 1; });
  $("r-cats").innerHTML = Object.keys(cats).sort().map(c => `<button class="${hidden(c) ? "" : "sec"}" data-cat="${esc(c)}" aria-pressed="${hidden(c)}">${hidden(c) ? "🚫 " : ""}${esc(c)}</button>`).join("");
  const ex = words.filter(r => r.kind === "expr"), wd = words.filter(r => r.kind === "word");
  $("r-state").textContent = vids.length < 3 ? `Seulement ${vids.length} vidéo(s) avec sous-titres dans ce choix : la liste sera plus utile avec davantage de vidéos.`
    : `${vids.length} vidéos analysées · ${ex.length} expression(s) · ${wd.length} mot(s) · ${sq.length} séquence(s) · ${pat.length} modèle(s).`;
  const block = (t, l, note) => l.length ? `<h3 style="margin:14px 0 0">${t}</h3>${note ? `<p class="muted">${note}</p>` : ""}${l.map(rowHTML).join("")}` : "";
  $("r-list").innerHTML = block("Expressions et collocations", ex) + block("Mots", wd)
    + block("Séquences qui reviennent", sq, "Des mots qui se suivent à l'identique dans plusieurs vidéos.")
    + block("Modèles à trou", pat, "Un même mot associé à des mots variés du même type : une structure à apprendre.")
    + (!(ex.length + wd.length + sq.length + pat.length) ? `<p class="muted">Rien à ce seuil. Baisse le nombre de vidéos requis.</p>` : "");
}
async function openAt(id, start) {
  closeLibrary(); $("url").value = "https://www.youtube.com/watch?v=" + id; await loadVideo(id);
  for (let i = 0; i < 50 && !ready; i++) await new Promise(r => setTimeout(r, 100));
  const i = cues.findIndex(c => Math.abs(c.start - start) < 0.05); if (i >= 0) goTo(i);
}
$("recur").ontoggle = renderRecur;
$("r-scope").onchange = e => { recur.scope = e.target.value; saveRecur(); renderRecur(); };
$("r-words").oninput = e => { recur.words = +e.target.value; saveRecur(); renderRecur(); };
$("r-exprs").oninput = e => { recur.exprs = +e.target.value; saveRecur(); renderRecur(); };
$("r-seq").oninput = e => { recur.seq = +e.target.value; saveRecur(); renderRecur(); };
$("r-known").onchange = e => { recur.showKnown = e.target.checked; saveRecur(); renderRecur(); };
$("r-cats").onclick = e => {
  const c = e.target.closest("[data-cat]")?.dataset.cat; if (!c) return;
  recur.hide = hidden(c) ? recur.hide.filter(x => x !== c) : [...recur.hide, c]; saveRecur(); renderRecur();
};
$("r-list").onclick = e => {
  const b = e.target.closest("[data-r]"); if (!b) return;
  const row = b.closest(".rw"), k = row.dataset.k;
  if (b.dataset.r === "say") say(row.dataset.say, false);
  if (b.dataset.r === "know") { known.has(k) ? known.delete(k) : known.add(k); store.set("thai_video_known", [...known]); renderRecur(); }
  if (b.dataset.r === "open") openAt(b.dataset.v, +b.dataset.at);
};
$("r-copy").onclick = () => {
  const { words, sq, pat } = recurRows(), rows = [...words, ...sq, ...pat];
  if (!rows.length) return toast("Rien à copier avec ces réglages.");
  copyText(rows.map(r => [r.label, r.rom, r.sense, r.vids.length, r.kind === "word" ? r.cat : r.kind].join("\t")).join("\n"), `${rows.length} ligne(s) copiée(s) : thaï, romanisation, sens, nombre de vidéos, type.`);
};

toggleBtns(); renderSub(); renderList();
loadLexicon().then(migrate).then(() => {
  const last = store.get("thai_video_last", "");
  if (last) { $("url").value = "https://www.youtube.com/watch?v=" + last; loadVideo(last); }
});
