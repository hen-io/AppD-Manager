"use strict";
const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, nativeImage, screen, shell } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const lib = require("./lib");
const { text, fill, counted } = require("./shared/text");
const t = text.manager;
const update = require("./update");
const icons = require("./icons");
const desktopFile = `${lib.MANAGER_DESKTOP_ID}.desktop`;
app.setName(lib.MANAGER_DESKTOP_ID);
process.env.CHROME_DESKTOP = desktopFile;
app.setDesktopName?.(desktopFile);
if (lib.WINDOWS) app.setAppUserModelId(lib.windowsAppId("manager"));
app.setPath("userData", lib.managerDataDir);
app.userAgentFallback = app.userAgentFallback.split(" ").filter((token) => !/^(Electron|appd[\w-]*)\//i.test(token)).join(" ");
const applyLook = require("./app/darkmode").follow(() => lib.appearance().mode);
let win;
let pendingEdit = null;
function editRequest(argv) {
  const arg = argv.find((value) => value.startsWith("--appd-edit="));
  const [id, extension = ""] = arg ? arg.slice("--appd-edit=".length).split(":") : [];
  return /^[a-z0-9][a-z0-9_-]*$/.test(id || "") && /^[a-z]*$/.test(extension) ? { id, extension } : null;
}
pendingEdit = editRequest(process.argv);
const CORES = Math.max(1, require("os").availableParallelism?.() || require("os").cpus().length);
let lastUse = { at: 0, apps: {} };
const UNDO_MS = 12e3;
const trashTimers = /* @__PURE__ */ new Map();
let disk = { at: 0, value: null, pending: null };
let unsaved = false;
let leaving = false;
let stagedRuntime = null;
async function mayLeave() {
  if (!unsaved) return true;
  const response = await ask({
    icon: "save",
    buttons: t.unsaved.buttons,
    message: t.unsaved.message,
    detail: t.unsaved.detail
  });
  if (response === 2) return false;
  if (response === 0) return Boolean(await win.webContents.executeJavaScript("saveBeforeClose()").catch(() => false));
  return true;
}
function author() {
  const value = require("./package.json").author || {};
  let name;
  let url;
  let linkText = "";
  if (typeof value === "string") {
    name = value.replace(/\s*[<(].*$/, "").trim();
    url = (/\((https?:[^)]+)\)/.exec(value) || [])[1] || "";
  } else {
    name = String(value.name || "");
    url = String(value.url || "");
    linkText = String(value.linkText || "");
  }
  if (!/^https?:\/\//i.test(url)) url = "";
  if (url && !linkText) linkText = url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return { name, url, linkText: url ? linkText : "" };
}
const previews = /* @__PURE__ */ new Map();
function iconPreview(file) {
  if (!file) return null;
  try {
    const { mtimeMs, size } = fs.statSync(file);
    const stamp = `${mtimeMs}:${size}`;
    const kept = previews.get(file);
    if (kept && kept.stamp === stamp) return kept.url;
    let url;
    if (/\.svg$/i.test(file)) url = `data:image/svg+xml;base64,${fs.readFileSync(file).toString("base64")}`;
    else {
      const image = nativeImage.createFromPath(file);
      url = image.isEmpty() ? null : image.resize({ width: 96 }).toDataURL();
    }
    previews.set(file, { stamp, url });
    return url;
  } catch {
    return null;
  }
}
function state() {
  const apps = lib.list().map((id) => {
    try {
      const cfg = lib.load(id);
      return { id, cfg, iconUrl: iconPreview(lib.iconFile(id, cfg)) };
    } catch (e) {
      return { id, error: e.message };
    }
  });
  return {
    apps,
    defaults: lib.fresh(),
    rules: lib.RULES,
    appearance: lib.appearance(),
    prefs: lib.prefs(),
    modes: lib.MODES,
    palettes: lib.PALETTES,
    customDefault: lib.DEFAULT_CUSTOM,
    templates: require("./templates"),
    extensionCategories: lib.EXTENSION_CATEGORIES,
    storeLibrary: lib.storeLibrary(),
    extensionUse: apps.reduce((use, one) => {
      for (const entry of one.cfg ? [...one.cfg.extensions, ...one.cfg.customExtensions] : []) (use[entry] ||= []).push(one.id);
      return use;
    }, {}),
    extensionIcons: extensionIcons(),
    displays: handlers.displays(),
    lastUsed: handlers.lastUsed(),
    imported: lib.importedExtensions(),
    extensions: lib.EXTENSIONS,
    sponsorCategories: Object.fromEntries(Object.entries(lib.SPONSOR_CATEGORIES).map(([name, info]) => [name, { ...info, choices: lib.sponsorChoices(name) }])),
    appsDir: lib.appsDir(),
    appsDirFixed: Boolean(process.env.APPD_APPS_DIR),
    appTypes: lib.APP_TYPES,
    version: app.getVersion(),
    updateRepo: update.REPO,
    author: author(),
    edit: pendingEdit,
    runtime: { electron: process.versions.electron, chromium: process.versions.chrome },
    projectUrl: `https://github.com/${update.REPO}`,
    extensionKeys: lib.EXTENSION_KEYS,
    extensionDefaults: lib.extensionDefaults()
  };
}
async function changeAppsDir(dir) {
  if (process.env.APPD_APPS_DIR) throw new Error(t.folder.fixed);
  const { moved, left } = await lib.moveApps(dir || lib.defaultAppsDir);
  lib.setAppsDir(dir);
  lib.sync();
  const parts = [];
  if (moved.length) parts.push(counted(t.folder.moved, moved.length));
  if (left.length) parts.push(fill(t.folder.left, { apps: left.join(", ") }));
  return { ...state(), message: parts.join(" "), problem: left.length > 0 };
}
function ask(question) {
  const cancel = question.cancel ?? question.buttons.length - 1;
  return win.webContents.executeJavaScript(`window.ask(${JSON.stringify({ ...question, cancel })})`).catch(() => cancel);
}
async function offerRestart(ids) {
  if (!ids.length) return "";
  const names = ids.map((id) => {
    try {
      return lib.load(id).name;
    } catch {
      return id;
    }
  });
  const one = ids.length === 1;
  const mode = lib.prefs().restartOnSave;
  const kept = t.restart.kept[one ? 0 : 1];
  if (mode === "never") return kept;
  const response = mode === "always" ? 0 : await ask({
    icon: "restart",
    buttons: [t.restart.now[one ? 0 : 1], t.restart.later],
    message: counted(t.restart.message, ids.length, { name: names[0] }),
    detail: counted(t.restart.detail, ids.length, { names: names.join(", ") })
  });
  if (response !== 0) return kept;
  for (const id of ids) restartApp(id);
  return t.restart.done[one ? 0 : 1];
}
function startApp(id, extra = []) {
  const cfg = lib.load(id);
  const env = { ...process.env };
  delete env.CHROME_DESKTOP;
  const [command, args] = lib.runCommand(id, [...lib.startFlags(cfg), ...extra]);
  const child = spawn(command, args, { detached: true, stdio: "ignore", env });
  child.on("error", () => {
  });
  child.unref();
}
const restartApp = (id) => startApp(id, ["--appd-action=restart"]);
const handlers = {
  state() {
    const value = state();
    pendingEdit = null;
    return value;
  },
  async saveExtensionDefaults(input) {
    const loaded = (id) => {
      try {
        const cfg = lib.load(id);
        return JSON.stringify(cfg.extensions.flatMap((name) => (lib.EXTENSION_KEYS[name] || []).map((key) => cfg[key])));
      } catch {
        return "";
      }
    };
    const before = Object.fromEntries(lib.list().filter((id) => lib.runningPid(id)).map((id) => [id, loaded(id)]));
    lib.setExtensionDefaults(input);
    const restart = await offerRestart(Object.keys(before).filter((id) => loaded(id) !== before[id]));
    return { state: state(), restart };
  },
  setUnsaved(value) {
    unsaved = Boolean(value);
  },
  async save(id, input) {
    const cfg = { ...lib.fresh(), ...id ? lib.load(id) : {} };
    for (const key of Object.keys(lib.DEFAULTS)) {
      if (key in input) cfg[key] = input[key];
    }
    if (!cfg.name) throw new Error(t.save.noName);
    if (!cfg.url) throw new Error(t.save.noUrl);
    id ||= lib.newId(cfg.name);
    lib.save(id, cfg);
    lib.sync();
    const restart = await offerRestart(lib.runningPid(id) ? [id] : []);
    return { id, state: state(), restart };
  },
  async remove(id) {
    lib.checkId(id);
    const response = !lib.prefs().confirmRemove ? 0 : await ask({
      icon: "delete",
      danger: true,
      buttons: t.remove.buttons,
      message: fill(t.remove.message, { id }),
      detail: fill(t.remove.detail, { folder: lib.appDir(id) })
    });
    if (response !== 0) return { removed: false };
    if (lib.close(id)) {
      for (let tries = 0; tries < 30 && lib.runningPid(id); tries++) await new Promise((done) => setTimeout(done, 100));
    }
    if (lib.runningPid(id)) throw new Error(text.errors.closeFirst);
    const undo = lib.remove(id);
    lib.sync();
    clearTimeout(trashTimers.get(id));
    if (undo) trashTimers.set(id, setTimeout(() => {
      trashTimers.delete(id);
      lib.emptyTrash(id);
    }, UNDO_MS + 3e3));
    return { removed: true, undo, state: state() };
  },
  undoRemove(id) {
    clearTimeout(trashTimers.get(id));
    trashTimers.delete(id);
    lib.restore(id);
    lib.sync();
    return { state: state() };
  },
  setPrefs: (next) => lib.setPrefs(Object(next)),
  setAppearance(next) {
    const now = lib.setAppearance({
      ...next.mode ? { mode: String(next.mode) } : {},
      ...next.palette ? { palette: String(next.palette) } : {},
      ...next.custom && typeof next.custom === "object" ? { custom: next.custom } : {}
    });
    applyLook();
    return now;
  },
  async exportApps() {
    const { filePath } = await dialog.showSaveDialog(win, {
      title: t.backup.exportTitle,
      defaultPath: `appd-manager-apps-${(/* @__PURE__ */ new Date()).toLocaleDateString("sv")}.json`,
      filters: [{ name: t.backup.fileKind, extensions: ["json"] }]
    });
    if (!filePath) return null;
    const data = lib.exportApps();
    fs.writeFileSync(filePath, JSON.stringify(data));
    return counted(t.backup.exported, data.apps.length, { file: filePath });
  },
  async importApps() {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: t.backup.importTitle,
      properties: ["openFile"],
      filters: [{ name: t.backup.fileKind, extensions: ["json"] }]
    });
    if (!filePaths[0]) return null;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filePaths[0], "utf8"));
    } catch {
      throw new Error(t.backup.unreadable);
    }
    const { added, skipped } = lib.importApps(data);
    lib.sync();
    const parts = [added.length ? counted(t.backup.imported, added.length, { apps: added.join(", ") }) : t.backup.importedNone];
    if (skipped.length) parts.push(fill(t.backup.leftOut, { apps: skipped.join("; ") }));
    return { state: state(), message: parts.join(" "), problem: skipped.length > 0 };
  },
  duplicate(id) {
    const copy = lib.duplicate(id);
    lib.sync();
    return { id: copy, state: state() };
  },
  async clearData(id) {
    lib.checkId(id);
    const response = await ask({
      icon: "delete",
      danger: true,
      buttons: t.clearData.buttons,
      message: fill(t.clearData.message, { name: lib.load(id).name }),
      detail: t.clearData.detail
    });
    if (response !== 0) return false;
    if (lib.close(id)) {
      for (let tries = 0; tries < 50 && lib.runningPid(id); tries++) await new Promise((done) => setTimeout(done, 100));
    }
    lib.clearData(id);
    return true;
  },
  async askUnsaved() {
    const response = await ask({
      icon: "save",
      buttons: t.unsaved.buttons,
      message: t.unsaved.message,
      detail: t.unsaved.detail
    });
    return ["save", "discard", "stay"][response];
  },
  usage() {
    const now = Date.now();
    const use = lib.resourceUse();
    const result = {};
    for (const [id, { memory, cpuSeconds }] of Object.entries(use)) {
      const last = lastUse.apps[id];
      const seconds = (now - lastUse.at) / 1e3;
      result[id] = { memory, cpu: last !== void 0 && seconds > 0.5 ? Math.max(0, (cpuSeconds - last) / seconds / CORES * 100) : null };
    }
    lastUse = { at: now, apps: Object.fromEntries(Object.entries(use).map(([id, { cpuSeconds }]) => [id, cpuSeconds])) };
    return result;
  },
  runningApps: () => lib.list().filter((id) => lib.runningPid(id)),
  diskUse(fresh) {
    if (fresh || !disk.value || Date.now() - disk.at > 12e4) {
      disk.pending ||= lib.diskUse().then((value) => {
        disk = { at: Date.now(), value, pending: null };
        return value;
      }, () => {
        disk.pending = null;
        return disk.value || {};
      });
      return disk.pending;
    }
    return disk.value;
  },
  lastUsed: () => Object.fromEntries(lib.list().map((id) => [id, lib.lastUsed(id)])),
  displays() {
    const main = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y).map((display) => ({ bounds: display.bounds, workArea: display.workArea, primary: display.id === main }));
  },
  close(id) {
    lib.checkId(id);
    lib.close(id);
  },
  restart(id) {
    lib.checkId(id);
    restartApp(id);
  },
  launch(id) {
    startApp(id);
  },
  testAlert({ id, name, body } = {}) {
    if (!Notification.isSupported()) throw new Error(t.alertUnsupported);
    if (id) {
      lib.checkId(id);
      startApp(id, [`--appd-alert-test=${Buffer.from(String(body || "")).toString("base64")}`]);
      return;
    }
    new Notification({ title: String(name || t.windowTitle), body: String(body || ""), silent: true }).show();
  },
  openInstance(id) {
    lib.checkId(id);
    startApp(id, [`--appd-instance=${lib.freeInstance(id)}`]);
  },
  async pickFolder(title) {
    const { filePaths } = await dialog.showOpenDialog(win, { title: String(title || text.ui.form.chooseFolderTitle), properties: ["openDirectory", "createDirectory"] });
    return filePaths[0] || null;
  },
  async pickIcon() {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: t.pick.icon,
      properties: ["openFile"],
      filters: [{ name: t.pick.images, extensions: ["png", "svg"] }]
    });
    return filePaths[0] ? { path: filePaths[0], url: iconPreview(filePaths[0]) } : null;
  },
  fetchIcons: (url) => icons.fetchIcons(url),
  async pickAppsDir() {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: t.pick.appsFolder,
      defaultPath: lib.appsDir(),
      properties: ["openDirectory", "createDirectory"]
    });
    return filePaths[0] ? changeAppsDir(filePaths[0]) : null;
  },
  resetAppsDir: () => changeAppsDir(null),
  async openAppsDir() {
    fs.mkdirSync(lib.appsDir(), { recursive: true });
    const error = await shell.openPath(lib.appsDir());
    if (error) throw new Error(error);
  },
  async setAppExtension(id, entry, on) {
    lib.checkId(id);
    const cfg = lib.load(id);
    const list = entry in lib.EXTENSIONS ? "extensions" : "customExtensions";
    const others = cfg[list].filter((other) => other !== entry);
    cfg[list] = on ? [...others, String(entry)] : others;
    lib.save(id, cfg);
    const restart = await offerRestart(lib.runningPid(id) ? [id] : []);
    return { state: state(), restart };
  },
  async addStoreExtension(text2) {
    const storeId = storeIdIn(text2);
    if (!storeId) throw new Error(t.extension.notOne);
    const known = Object.entries(lib.STORE_EXTENSIONS).find(([, id]) => id === storeId);
    if (known) throw new Error(fill(t.extension.inCatalog, { name: lib.EXTENSIONS[known[0]].name }));
    try {
      await require("./app/store-extension")(storeId, lib.root);
    } catch (e) {
      throw new Error(fill(t.extension.notFetched, { why: e.message }));
    }
    lib.addStoreExtension(storeId);
    return { state: state(), entry: `store:${storeId}` };
  },
  async removeStoreExtension(storeId) {
    const info = lib.storeLibrary()[storeId];
    const response = await ask({
      icon: "delete",
      danger: true,
      buttons: t.extension.removeButtons,
      message: fill(t.extension.removeMessage, { name: info ? info.name : storeId }),
      detail: t.extension.removeDetail
    });
    if (response !== 0) return null;
    lib.removeStoreExtension(String(storeId));
    return { state: state() };
  },
  async fetchStorePicture(name) {
    const storeId = lib.STORE_EXTENSIONS[name];
    if (!storeId) return extensionIcons();
    const file = pictureOfStore(storeId);
    if (!fs.existsSync(file)) {
      const { net } = require("electron");
      const page = await (await net.fetch(`https://chromewebstore.google.com/detail/${storeId}`, {
        headers: { "user-agent": "AppD-Manager (extension catalog)" },
        credentials: "omit"
      })).text();
      const address = /property="og:image" content="(https:\/\/lh3\.googleusercontent\.com\/[^"]+)"/.exec(page)?.[1];
      if (!address) throw new Error(text.errors.noPicture);
      const picture = Buffer.from(await (await net.fetch(address.replace(/=s\d+[^/=]*$/, "=s128"))).arrayBuffer());
      if (nativeImage.createFromBuffer(picture).isEmpty()) throw new Error(text.errors.notPicture);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, nativeImage.createFromBuffer(picture).toPNG());
    }
    return extensionIcons();
  },
  openStorePage(storeId) {
    if (lib.STORE_ID.test(String(storeId))) shell.openExternal(`https://chromewebstore.google.com/detail/${storeId}`);
  },
  async importExtension() {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: t.pick.extensionFolder,
      properties: ["openDirectory"]
    });
    if (!filePaths[0]) return null;
    lib.importExtension(filePaths[0]);
    return { state: state() };
  },
  async removeExtension(name) {
    const info = lib.importedExtensions()[name];
    const response = await ask({
      icon: "delete",
      danger: true,
      buttons: t.extension.removeButtons,
      message: fill(t.extension.removeMessage, { name: info ? info.name : name }),
      detail: t.extension.removeDetail
    });
    if (response !== 0) return null;
    lib.removeImportedExtension(String(name));
    return { state: state() };
  },
  openProjectPage() {
    shell.openExternal(`https://github.com/${update.REPO}`);
  },
  async exit() {
    const running = lib.list().filter((id) => lib.runningPid(id));
    if (running.length) {
      const response = await ask({
        icon: "exit",
        buttons: t.exit.buttons,
        message: t.exit.message,
        detail: counted(t.exit.detail, running.length)
      });
      if (response !== 0) return false;
    }
    if (!await mayLeave()) return false;
    for (const id of running) lib.close(id);
    leaving = true;
    setTimeout(() => app.quit(), 100);
    return true;
  },
  async showLog(id) {
    lib.checkId(id);
    const file = path.join(lib.appDir(id), "events.log");
    if (!fs.existsSync(file)) throw new Error(t.noLog);
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
  },
  showConfig(id) {
    lib.checkId(id);
    if (!fs.existsSync(lib.configPath(id))) throw new Error(fill(t.noFile, { file: lib.configPath(id) }));
    shell.showItemInFolder(lib.configPath(id));
  },
  openAuthorLink() {
    const { url } = author();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  },
  checkUpdate: () => update.check(),
  releases: () => update.releases(),
  async openBackups() {
    fs.mkdirSync(update.backupsDir, { recursive: true });
    const error = await shell.openPath(update.backupsDir);
    if (error) throw new Error(error);
  },
  async askUpdate(info) {
    const how = info.blocked || fill(t.update.how, { current: info.current });
    const buttons = info.blocked ? [t.update.ok, t.update.releasePage] : [t.update.now, t.update.later, t.update.releasePage];
    const response = await ask({
      icon: "update",
      buttons,
      cancel: info.blocked ? 0 : 1,
      message: fill(info.beta ? t.update.messageBeta : t.update.message, { version: info.latest }),
      release: { name: info.name, tag: info.tag, latest: info.latest, notes: info.notes },
      detail: how
    });
    if (buttons[response] === t.update.releasePage) handlers.openReleasePage(info.url);
    return !info.blocked && response === 0;
  },
  openReleasePage(url) {
    const page = String(url || "");
    shell.openExternal(page.startsWith(`https://github.com/${update.REPO}/`) ? page : update.releasesUrl);
  },
  async installUpdate(tag, restart = true) {
    const { version, staged } = await update.install(tag || void 0);
    stagedRuntime = staged || null;
    if (restart) setTimeout(() => handlers.restartManager(), 1500);
    return version;
  },
  runtimeNeeded: () => update.runtimeBehind() || null,
  staleApps() {
    const since = update.installedAt();
    const apps = [];
    for (const id of since ? lib.list() : []) {
      const pid = lib.runningPid(id);
      const started = pid ? lib.startedAt(pid) : 0;
      if (!started || started > since - 1e3) continue;
      let name = id;
      try {
        name = lib.load(id).name;
      } catch {
      }
      apps.push({ id, name });
    }
    return { since, apps };
  },
  restartApps(ids) {
    for (const id of Array.isArray(ids) ? ids : []) {
      lib.checkId(id);
      if (lib.runningPid(id)) restartApp(id);
    }
  },
  async updateRuntime() {
    const version = update.runtimeBehind();
    if (!version) return null;
    stagedRuntime = (await update.updateRuntime()).staged || null;
    setTimeout(() => handlers.restartManager(), 1500);
    return version;
  },
  restartManager() {
    if (stagedRuntime) {
      const running = lib.list().filter((id) => lib.runningPid(id));
      update.finishRuntime(stagedRuntime, running);
      for (const id of running) lib.close(id);
      setTimeout(() => app.exit(0), 300);
      return;
    }
    app.relaunch();
    app.exit(0);
  }
};
const pictureOfStore = (storeId) => path.join(lib.storeDir, "pictures", `${storeId}.png`);
function extensionIcons() {
  const icons2 = {};
  const own = (entry, folder) => {
    try {
      const info = lib.describeExtension(folder);
      const url = info.icon && iconPreview(path.join(folder, info.icon));
      if (url) icons2[entry] = url;
    } catch {
    }
  };
  for (const [name, storeId] of Object.entries(lib.STORE_EXTENSIONS)) {
    own(name, path.join(lib.storeDir, storeId));
    if (!icons2[name]) {
      const url = iconPreview(pictureOfStore(storeId));
      if (url) icons2[name] = url;
    }
  }
  for (const storeId of Object.keys(lib.storeLibrary())) own(`store:${storeId}`, path.join(lib.storeDir, storeId));
  for (const name of Object.keys(lib.importedExtensions())) own(name, lib.extensionFolder(name));
  return icons2;
}
function storeIdIn(text2) {
  const found = /(?:^|[/=\s])([a-p]{32})(?:$|[/?#&\s])/.exec(` ${String(text2).trim()} `);
  return found ? found[1] : "";
}
for (const [name, fn] of Object.entries(handlers)) {
  ipcMain.handle(name, async (event, ...args) => {
    try {
      if (!win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame) throw new Error(t.notAllowed);
      return { value: await fn(...args) };
    } catch (e) {
      return { error: e.message };
    }
  });
}
function createWindow() {
  const room = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1680, room.width),
    height: Math.min(1e3, room.height),
    minWidth: Math.min(1040, room.width),
    minHeight: 560,
    title: t.windowTitle,
    icon: path.join(__dirname, "manager", lib.WINDOWS ? "icon.ico" : "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "manager", "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.on("close", async (event) => {
    if (!unsaved || leaving) return;
    event.preventDefault();
    if (!await mayLeave()) return;
    leaving = true;
    win.close();
  });
  win.loadFile(path.join(__dirname, "manager", "index.html"), { query: { palette: lib.appearance().palette, custom: JSON.stringify(lib.appearance().custom) } });
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const edit = editRequest(argv);
    if (edit) win.webContents.executeJavaScript(`window.editApp(${JSON.stringify(edit.id)}, ${JSON.stringify(edit.extension)})`).catch(() => {
    });
  });
  app.on("window-all-closed", () => app.quit());
  Menu.setApplicationMenu(null);
  lib.emptyTrash();
  update.purgeBackups();
  update.tidy();
  app.whenReady().then(async () => {
    try {
      lib.sync();
    } catch (e) {
      console.error(`appd: ${e.message}`);
    }
    if (fs.existsSync(path.join(__dirname, "manager", "src"))) {
      await require("./manager/build-ui").ensureUi().catch((e) => console.error(`appd: the manager's page could not be built: ${e.message}`));
    }
    createWindow();
  });
}
