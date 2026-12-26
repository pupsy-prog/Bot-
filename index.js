const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const AdmZip = require("adm-zip");
const bplistParse = require("bplist-parser");
const bplistCreate = require("bplist-creator");
const plist = require("plist");
const Jimp = require("jimp");

const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) { console.error("Не задана переменная BOT_TOKEN"); process.exit(1); }
const ZSIGN = process.env.ZSIGN || "zsign";
const API = "https://api.telegram.org/bot" + TOKEN + "/";
const FILE = "data.json";

let db = {};
try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) {}
function load(k) { return db[k] || ""; }
function save(k, v) { db[k] = v; fs.writeFileSync(FILE, JSON.stringify(db)); }
function get(k, d) { var v = load(k); return v ? JSON.parse(v) : d; }
function put(k, v) { save(k, JSON.stringify(v)); }

async function api(method, params) {
  try {
    const r = await fetch(API + method, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params || {})
    });
    const j = await r.json();
    if (!j.ok) console.log("Ошибка " + method + ": " + j.description);
    return j;
  } catch (e) { console.log("Сеть: " + e.message); return { ok: false, description: e.message }; }
}
function send(chat, text, kb) {
  var p = { chat_id: chat, text: text, parse_mode: "HTML" };
  if (kb) p.reply_markup = kb;
  return api("sendMessage", p);
}
function edit(cb, text, kb) {
  var p = { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: text, parse_mode: "HTML" };
  if (kb) p.reply_markup = kb;
  return api("editMessageText", p);
}
function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

async function download(fileId, dest) {
  const r = await api("getFile", { file_id: fileId });
  if (!r.ok) throw new Error(r.description || "не удалось получить файл");
  const res = await fetch("https://api.telegram.org/file/bot" + TOKEN + "/" + r.result.file_path);
  if (!res.ok) throw new Error("ошибка загрузки (файл может быть больше 20 МБ)");
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => err
        ? reject(new Error(String(stderr || stdout || err.message).slice(-500)))
        : resolve(stdout));
  });
}
async function sendFile(chat, filePath, name, caption) {
  const form = new FormData();
  form.append("chat_id", String(chat));
  form.append("caption", caption);
  form.append("document", new Blob([fs.readFileSync(filePath)]), name);
  const r = await fetch(API + "sendDocument", { method: "POST", body: form });
  return r.json();
}

function readPlistObj(p) {
  const buf = fs.readFileSync(p);
  if (buf.slice(0, 6).toString("ascii") === "bplist") {
    return { obj: bplistParse.parseBuffer(buf)[0], binary: true };
  }
  return { obj: plist.parse(buf.toString("utf8")), binary: false };
}
function writePlistObj(p, obj, binary) {
  if (binary) fs.writeFileSync(p, bplistCreate(obj));
  else fs.writeFileSync(p, plist.build(obj), "utf8");
}
function findAppDir(root) {
  const payload = path.join(root, "Payload");
  const items = fs.readdirSync(payload);
  const appName = items.find(i => i.endsWith(".app"));
  if (!appName) throw new Error("внутри IPA не найдена папка .app");
  return path.join(payload, appName);
}
function isWatchExtPlist(obj) {
  if (obj.WKCompanionAppBundleIdentifier) return true;
  const id = obj.CFBundleIdentifier || "";
  return /\.watchkitapp(\.|$)|watchkitextension/.test(id);
}

function applyMutations(appDir, sel, vals) {
  const report = [];
  const mainPlistPath = path.join(appDir, "Info.plist");
  const { obj, binary } = readPlistObj(mainPlistPath);
  const oldBundleId = obj.CFBundleIdentifier;

  if (sel.bundle && vals.bundle) {
    obj.CFBundleIdentifier = vals.bundle;
    report.push("Bundle ID: <code>" + esc(oldBundleId) + "</code> → <code>" + esc(vals.bundle) + "</code>");
  }
  if (sel.name && vals.name) {
    obj.CFBundleDisplayName = vals.name;
    obj.CFBundleName = vals.name.slice(0, 15);
    report.push("Имя приложения: " + esc(vals.name));
  }
  if (sel.ver && vals.ver) { obj.CFBundleShortVersionString = vals.ver; report.push("Версия: " + esc(vals.ver)); }
  if (sel.build && vals.build) { obj.CFBundleVersion = String(vals.build); report.push("Build: " + esc(vals.build)); }
  if (sel.minios && vals.minios) { obj.MinimumOSVersion = vals.minios; report.push("Минимальная iOS: " + esc(vals.minios)); }
  if (sel.files) {
    obj.UIFileSharingEnabled = true;
    obj.LSSupportsOpeningDocumentsInPlace = true;
    report.push("Доступ к файлам: включён");
  }
  if (sel.nourl) {
    if (obj.CFBundleURLTypes) { delete obj.CFBundleURLTypes; report.push("URL-схемы: удалены"); }
    else report.push("URL-схемы: не найдены");
  }
  if (sel.nodev) {
    var had = false;
    if (obj.UIRequiredDeviceCapabilities) { delete obj.UIRequiredDeviceCapabilities; had = true; }
    if (obj.UISupportedDevices) { delete obj.UISupportedDevices; had = true; }
    report.push("Ограничение устройств: " + (had ? "снято" : "не найдено"));
  }
  writePlistObj(mainPlistPath, obj, binary);

  const plugins = path.join(appDir, "PlugIns");
  var extItems = fs.existsSync(plugins) ? fs.readdirSync(plugins).filter(n => n.endsWith(".appex")) : [];
  var extUpdated = 0, extRemoved = 0, watchRemoved = 0;

  extItems.forEach(ext => {
    const extDir = path.join(plugins, ext);
    const extPlistPath = path.join(extDir, "Info.plist");
    if (!fs.existsSync(extPlistPath)) return;
    const { obj: extObj, binary: extBinary } = readPlistObj(extPlistPath);
    const watch = isWatchExtPlist(extObj);

    if (sel.rmwatch && watch) { fs.rmSync(extDir, { recursive: true, force: true }); watchRemoved++; return; }
    if (sel.rmext && !watch) { fs.rmSync(extDir, { recursive: true, force: true }); extRemoved++; return; }

    if (sel.bundle && vals.bundle && oldBundleId && (extObj.CFBundleIdentifier || "").startsWith(oldBundleId)) {
      const suffix = extObj.CFBundleIdentifier.slice(oldBundleId.length);
      extObj.CFBundleIdentifier = vals.bundle + suffix;
      writePlistObj(extPlistPath, extObj, extBinary);
      extUpdated++;
    }
  });

  const watchDir = path.join(appDir, "Watch");
  if (sel.rmwatch && fs.existsSync(watchDir)) { fs.rmSync(watchDir, { recursive: true, force: true }); watchRemoved++; }

  if (sel.rmext) report.push("Расширения: удалено " + extRemoved);
  if (sel.rmwatch) report.push("Watch-приложение: удалено частей — " + watchRemoved);
  if (sel.bundle && extUpdated) report.push("Bundle ID расширений обновлён: " + extUpdated);

  if (sel.rmdylib) {
    var removed = 0;
    const fwDir = path.join(appDir, "Frameworks");
    [appDir, fwDir].forEach(dir => {
      if (!fs.existsSync(dir)) return;
      fs.readdirSync(dir).forEach(f => {
        if (f.endsWith(".dylib")) { fs.rmSync(path.join(dir, f)); removed++; }
      });
    });
    report.push("Удалено dylib: " + removed);
  }

  return { report, obj, binary, mainPlistPath };
}

async function applyIcon(appDir, obj, iconPath, report) {
  const names = new Set();
  function collect(section) {
    const icons = obj[section];
    if (icons && icons.CFBundlePrimaryIcon && icons.CFBundlePrimaryIcon.CFBundleIconFiles) {
      icons.CFBundlePrimaryIcon.CFBundleIconFiles.forEach(n => names.add(n));
    }
  }
  collect("CFBundleIcons");
  collect("CFBundleIcons~ipad");
  if (names.size === 0) { report.push("Иконка: файлы иконок не найдены, пропущено"); return; }

  const base = await Jimp.read(iconPath);
  const files = fs.readdirSync(appDir);
  var changed = 0;
  for (const n of names) {
    const matches = files.filter(f => f.startsWith(n) && /\.png$/i.test(f));
    for (const m of matches) {
      const sizeMatch = m.match(/(\d+(?:\.\d+)?)x\1/);
      const size = sizeMatch ? Math.round(parseFloat(sizeMatch[1])) : 180;
      const clone = base.clone().cover(size, size);
      await clone.writeAsync(path.join(appDir, m));
      changed++;
    }
  }
  report.push("Иконка: обновлено файлов — " + changed);
}

async function signIpa(appRoot, cert) {
  await run(ZSIGN, [
    "-k", cert.p12path, "-p", cert.pass, "-m", cert.provpath,
    "-o", appRoot + "_signed.ipa", appRoot + ".ipa"
  ]);
  return appRoot + "_signed.ipa";
}

async function processIpa(chat, st, certs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
  try {
    await send(chat, "⏳ Обрабатываю файл, подождите...");
    const inPath = dir + "/in.ipa";
    await download(st.ipa.fileId, inPath);

    const zip = new AdmZip(inPath);
    zip.extractAllTo(dir, true);
    const appDir = findAppDir(dir);

    const { report, obj } = applyMutations(appDir, st.sel, st.vals);

    if (st.sel.icon && st.vals.icon) {
      const iconPath = dir + "/icon_src";
      await download(st.vals.icon, iconPath);
      await applyIcon(appDir, obj, iconPath, report);
    }

    const outZip = new AdmZip();
    outZip.addLocalFolder(path.join(dir, "Payload"), "Payload");
    var outPath = dir + "/out.ipa";
    outZip.writeZip(outPath);

    var signedNote = "";
    if (st.sel.sign) {
      const cert = certs[st.certIdx];
      if (!cert) {
        signedNote = "\n⚠️ Подпись: нет сертификата (добавь в /account)";
      } else {
        const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "cert-"));
        const p12path = certDir + "/c.p12";
        const provpath = certDir + "/p.mobileprovision";
        await download(cert.p12, p12path);
        await download(cert.prov, provpath);
        fs.renameSync(outPath, dir + "/base.ipa");
        try {
          const signed = await signIpa(dir + "/base", { p12path, provpath, pass: cert.pass });
          outPath = signed;
          signedNote = "\n✅ Подписано сертификатом «" + esc(cert.name) + "»";
        } catch (e) {
          outPath = dir + "/base.ipa";
          signedNote = "\n⚠️ Подпись не удалась: " + esc(e.message);
        }
        fs.rmSync(certDir, { recursive: true, force: true });
      }
    } else {
      signedNote = "\n⚠️ Подпись снята — переподпиши файл перед установкой.";
    }

    const outName = st.ipa.name + "_mod.ipa";
    const caption = "✅ <b>Готово</b>\n\n" + report.join("\n") + signedNote;
    const j = await sendFile(chat, outPath, outName, caption);
    if (!j.ok) await send(chat, "Не удалось отправить файл: " + j.description);
  } catch (e) {
    await send(chat, "❌ Ошибка: " + esc(e.message));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

var START = "Готово к работе\n\nПришли мне IPA-файл, чтобы полностью настроить его.\n\n📖 Подробная инструкция — /help.";
var HELP = "📖 <b>Как настроить IPA</b>\n\n" +
  "Пришли .ipa, отметь нужные пункты и нажми «Применить». Bundle ID, имя, версия, Build, минимальная iOS, иконка, доступ к файлам, удаление расширений/Watch, снятие ограничения устройств, удаление URL-схем и dylib — выполняются по-настоящему.\n\n" +
  "⚠️ Внедрение .dylib пока не реализовано технически — параметр только сохраняется.\n\n" +
  "📄 «Подписать сертификатом» требует добавленного P12 + mobileprovision + пароль (через /account).\n" +
  "После изменений подпись снимается, если не выбрать подпись отдельно.";

var PAGES = [
  [["bundle", "Bundle ID"], ["name", "Имя приложения"], ["icon", "Иконка"],
   ["ver", "Версия"], ["build", "Build"], ["minios", "Минимальная iOS"],
   ["sign", "Подписать сертификатом"]],
  [["rmdylib", "Удалить dylib"], ["dylib", "Внедрить .dylib (пока не работает)"]],
  [["files", "Доступ к файлам"], ["rmext", "Удалить расширения"],
   ["rmwatch", "Удалить Watch-приложение"], ["nodev", "Снять ограничение устройств"],
   ["nourl", "Убрать URL-схемы"]]
];
var PAGE_TITLES = ["Основное", "Компоненты", "Дополнительное"];
var VALUE_FIELDS = ["bundle", "name", "icon", "ver", "build", "minios"];
var ASK = {
  bundle: "Отправь новый Bundle ID, например com.example.app",
  name: "Отправь новое имя приложения",
  icon: "Отправь картинку для иконки (как фото или файл)",
  ver: "Отправь новую версию, например 1.2.3",
  build: "Отправь новый номер Build, например 155",
  minios: "Отправь минимальную версию iOS, например 15.0"
};
var CHECK = { bundle: /^[A-Za-z0-9.\-]+$/, ver: /^\d+(\.\d+){0,2}$/, build: /^\d+$/, minios: /^\d+(\.\d+){0,2}$/ };

function mb(n) { return (n / 1048576).toFixed(1) + " МБ"; }
function editText(st) {
  var p = st.page || 0;
  return "📦 <b>IPA принят</b>\n\nПриложение: " + esc(st.ipa.name) + "\nРазмер: " + mb(st.ipa.size) +
    "\n\n<b>Редактирование — " + PAGE_TITLES[p] + "</b>  <i>(стр. " + (p + 1) + "/" + PAGES.length + ")</i>\n\n<i>Отметь нужное и нажми «Применить».</i>";
}
function kbEdit(st) {
  var page = st.page || 0;
  var rows = PAGES[page].map(f => [{ text: (st.sel[f[0]] ? "[x] " : "[ ] ") + f[1], callback_data: "t:" + f[0] }]);
  var nav = [];
  if (page > 0) nav.push({ text: "‹ Назад", callback_data: "pg:" + (page - 1) });
  nav.push({ text: "ℹ️ " + (page + 1) + "/" + PAGES.length, callback_data: "noop" });
  if (page < PAGES.length - 1) nav.push({ text: "Далее ›", callback_data: "pg:" + (page + 1) });
  rows.push(nav);
  rows.push([{ text: "✅ Применить", callback_data: "apply" }, { text: "🔄 Сброс", callback_data: "reset" }]);
  rows.push([{ text: "❌ Закрыть", callback_data: "close" }]);
  return { inline_keyboard: rows };
}
function accText(user, uid) {
  var certs = get("certs_" + uid, []);
  var name = user.username ? "@" + user.username : user.first_name;
  return "📊 <b>Мой аккаунт</b>\n\nПользователь: " + esc(name) + "\nСертификатов: " + certs.length;
}
function accKb() {
  return { inline_keyboard: [[{ text: "📄 Мои сертификаты", callback_data: "certs" }], [{ text: "🔄 Обновить", callback_data: "accr" }]] };
}
function showCerts(cb, uid) {
  var certs = get("certs_" + uid, []);
  var text = certs.length ? "🔐 <b>Ваши сертификаты:</b>\n" + certs.map((c, i) => (i + 1) + ". " + esc(c.name)).join("\n") : "🔐 У вас пока нет сертификатов.";
  var rows = certs.map((c, i) => [{ text: "🗑 Удалить: " + c.name, callback_data: "del:" + i }]);
  rows.push([{ text: "➕ Добавить сертификат", callback_data: "add" }]);
  rows.push([{ text: "⬅️ Назад", callback_data: "acc" }]);
  edit(cb, text, { inline_keyboard: rows });
}

function nextStep(chat, uid, st) {
  if (st.queue && st.queue.length) {
    st.cur = st.queue.shift(); st.step = "val"; put("st_" + uid, st); send(chat, ASK[st.cur]); return;
  }
  var certs = get("certs_" + uid, []);
  if (st.sel.sign) {
    if (certs.length > 1 && st.certIdx === undefined) {
      st.step = "pick"; put("st_" + uid, st);
      send(chat, "Выбери сертификат:", { inline_keyboard: certs.map((c, i) => [{ text: c.name, callback_data: "pick:" + i }]) });
      return;
    }
    if (st.certIdx === undefined) st.certIdx = certs.length === 1 ? 0 : -1;
  }
  st.step = ""; put("st_" + uid, st);
  processIpa(chat, st, certs);
}

function handleValue(chat, uid, st, msg) {
  var k = st.cur, doc = msg.document, text = (msg.text || "").trim(), val = null;
  if (k === "icon") {
    if (msg.photo && msg.photo.length) val = msg.photo[msg.photo.length - 1].file_id;
    else if (doc && /^image\//.test(doc.mime_type || "")) val = doc.file_id;
    if (!val) { send(chat, "Нужна картинка."); return; }
  } else {
    if (!text || (CHECK[k] && !CHECK[k].test(text))) { send(chat, "Неверный формат.\n" + ASK[k]); return; }
    val = text;
  }
  st.vals[k] = val;
  nextStep(chat, uid, st);
}

function doCancel(chat, uid) {
  var st = get("st_" + uid, {});
  var states = st.step ? 1 : 0, sessions = st.ipa ? 1 : 0, jobs = (st.ipa && st.sel && Object.keys(st.sel).length > 0) ? 1 : 0;
  put("st_" + uid, {});
  send(chat, "❌ <b>Всё отменено</b>\n\nСброшено состояний: " + states + " · сессий: " + sessions + " · заданий: " + jobs + ".");
}

function onMessage(msg) {
  if (msg.chat.type !== "private") return;
  var chat = msg.chat.id, uid = msg.from.id, st = get("st_" + uid, {});
  var doc = msg.document, fname = doc ? (doc.file_name || "") : "", text = msg.text || "";

  if (text === "/start") { put("st_" + uid, {}); send(chat, START); return; }
  if (text === "/help") { send(chat, HELP); return; }
  if (text === "/account") { send(chat, accText(msg.from, uid), accKb()); return; }
  if (text === "/cancel") { doCancel(chat, uid); return; }

  if (st.step === "p12") {
    if (doc && /\.p12$/i.test(fname)) {
      st.p12 = doc.file_id; st.name = fname.replace(/\.p12$/i, ""); st.step = "prov";
      put("st_" + uid, st); send(chat, "Теперь отправьте файл .mobileprovision");
    } else send(chat, "Нужен файл .p12. /cancel для отмены.");
    return;
  }
  if (st.step === "prov") {
    if (doc && /\.mobileprovision$/i.test(fname)) {
      st.prov = doc.file_id; st.step = "pass"; put("st_" + uid, st);
      send(chat, "Отправьте пароль от сертификата текстом");
    } else send(chat, "Нужен файл .mobileprovision. /cancel для отмены.");
    return;
  }
  if (st.step === "pass") {
    if (text) {
      var certs = get("certs_" + uid, []);
      certs.push({ name: st.name, p12: st.p12, prov: st.prov, pass: text });
      put("certs_" + uid, certs); put("st_" + uid, {});
      api("deleteMessage", { chat_id: chat, message_id: msg.message_id });
      send(chat, "✅ Сертификат «" + esc(st.name) + "» добавлен", { inline_keyboard: [[{ text: "📄 Мои сертификаты", callback_data: "certs" }]] });
    } else send(chat, "Отправьте пароль текстом.");
    return;
  }

  if (doc && /\.ipa$/i.test(fname)) {
    st = { ipa: { name: fname.replace(/\.ipa$/i, ""), size: doc.file_size || 0, fileId: doc.file_id }, sel: {}, vals: {}, page: 0 };
    put("st_" + uid, st); send(chat, editText(st), kbEdit(st));
    return;
  }
  if (st.step === "val") { handleValue(chat, uid, st, msg); return; }
  send(chat, "Пришли IPA-файл или открой инструкцию — /help.");
}

function onCallback(cb) {
  var note = handleCb(cb);
  var p = { callback_query_id: cb.id };
  if (note) p.text = note;
  api("answerCallbackQuery", p);
}

function handleCb(cb) {
  var uid = cb.from.id, d = cb.data, chat = cb.message.chat.id, mid = cb.message.message_id;
  var st = get("st_" + uid, {}), certs = get("certs_" + uid, []);

  if (d === "noop") return "";
  if (d === "acc") { edit(cb, accText(cb.from, uid), accKb()); return ""; }
  if (d === "accr") { edit(cb, accText(cb.from, uid), accKb()); return "Обновлено"; }
  if (d === "certs") { showCerts(cb, uid); return ""; }
  if (d === "add") {
    put("st_" + uid, { step: "p12" });
    edit(cb, "Отправьте файл сертификата .p12", { inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "certs" }]] });
    return "";
  }
  if (d.indexOf("del:") === 0) {
    certs.splice(parseInt(d.split(":")[1], 10), 1);
    put("certs_" + uid, certs); showCerts(cb, uid); return "Удалено";
  }
  if (!st.ipa) return "Сессия устарела — пришли IPA заново";

  if (d.indexOf("t:") === 0) {
    var k = d.slice(2);
    if (st.sel[k]) delete st.sel[k]; else st.sel[k] = true;
    put("st_" + uid, st);
    api("editMessageReplyMarkup", { chat_id: chat, message_id: mid, reply_markup: kbEdit(st) });
    return "";
  }
  if (d.indexOf("pg:") === 0) { st.page = parseInt(d.slice(3), 10); put("st_" + uid, st); edit(cb, editText(st), kbEdit(st)); return ""; }
  if (d === "reset") { st.sel = {}; put("st_" + uid, st); api("editMessageReplyMarkup", { chat_id: chat, message_id: mid, reply_markup: kbEdit(st) }); return "Сброшено"; }
  if (d === "close") { put("st_" + uid, {}); api("deleteMessage", { chat_id: chat, message_id: mid }); return ""; }
  if (d === "apply") {
    if (Object.keys(st.sel).length === 0) return "Ничего не выбрано";
    st.queue = VALUE_FIELDS.filter(f => st.sel[f]);
    st.vals = {};
    nextStep(chat, uid, st);
    return "";
  }
  if (d.indexOf("pick:") === 0) {
    st.certIdx = parseInt(d.slice(5), 10);
    api("deleteMessage", { chat_id: chat, message_id: mid });
    nextStep(chat, uid, st);
    return "";
  }
  return "";
}

async function main() {
  let offset = 0;
  console.log("Бот запущен");
  while (true) {
    const r = await api("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
    if (!r.ok) { await new Promise(s => setTimeout(s, 3000)); continue; }
    for (const u of r.result) {
      offset = u.update_id + 1;
      try {
        if (u.message) onMessage(u.message);
        if (u.callback_query) onCallback(u.callback_query);
      } catch (e) { console.log("Ошибка:", e); }
    }
  }
}
main();
