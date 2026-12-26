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

// ---------- Скачивание / отправка файлов ----------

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

// ---------- Чтение/запись Info.plist (бинарный и текстовый) ----------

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

// ---------- Применение изменений ----------

function applyMutations(appDir, sel, vals) {
  const report = [];
  const mainPlistPath = path.join(appDir, "Info.plist");
  const { obj, binary } = readPlistObj(mainPlistPath);
  const oldBundleId = obj.CFBundleIdentifier;

  if (sel.bundle && vals.bundle) {
    obj.CFBundleIdentifier = vals.bundle;
    report.push("Bundle ID: " + esc(oldBundleId) + " → " + esc(vals.bundle));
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
    else report.push("URL-схемы: не найдены, нечего удалять");
  }
  if (sel.nodev) {
    var had = false;
    if (obj.UIRequiredDeviceCapabilities) { delete obj.UIRequiredDeviceCapabilities; had = true; }
    if (obj.UISupportedDevices) { delete obj.UISupportedDevices; had = true; }
    report.push("Ограничение устройств: " + (had ? "снято" : "не найдено"));
  }

  writePlistObj(mainPlistPath, obj, binary);

  // Расширения: каскад Bundle ID + разбор на watch / не-watch
  const plugins = path.join(appDir, "PlugIns");
  var extItems = [];
  if (fs.existsSync(plugins)) {
    extItems = fs.readdirSync(plugins).filter(n => n.endsWith(".appex"));
  }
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

  // Старый стиль Watch-приложения (папка Watch внутри .app)
  const watchDir = path.join(appDir, "Watch");
  if (sel.rmwatch && fs.existsSync(watchDir)) { fs.rmSync(watchDir, { recursive: true, force: true }); watchRemoved++; }

  if (sel.rmext) report.push("Расширения: удалено " + extRemoved);
  if (sel.rmwatch) report.push("Watch-приложение: удалено частей — " + watchRemoved);
  if (sel.bundle && extUpdated) report.push("Bundle ID расширений обновлён: " + extUpdated);

  // Удаление dylib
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

async function applyIcon(appDir, obj, binary, mainPlistPath, iconPath) {
  const names = new Set();
  function collect(section) {
    const icons = obj[section];
    if (icons && icons.CFBundlePrimaryIcon && icons.CFBundlePrimaryIcon.CFBundleIconFiles) {
      icons.CFBundlePrimaryIcon.CFBundleIconFiles.forEach(n => names.add(n));
    }
  }
  collect("CFBundleIcons");
  collect("CFBundleIcons~ipad");
  if (names.size === 0) return "Иконка: файлы иконок не найдены в Info.plist, пропущено";

  const base = await Jimp.read(iconPath);
  var changed = 0;
  const files = fs.readdirSync(appDir);
  for (const n of names) {
    const matches = files.filter(f => f.startsWith(n) && f.endsWith(".
