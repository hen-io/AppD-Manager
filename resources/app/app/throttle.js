"use strict";
const { app, BrowserWindow, WebContentsView, session } = require("electron");
const coverWindow = require("./overlay");
module.exports = function createThrottle(cfg, { note, because, pages = () => [], spared = () => [] }) {
  let stoppedPids = [];
  const held = /* @__PURE__ */ new Set();
  const pidsIn = (contents) => new Set([...new Set(contents)].filter((one) => !one.isDestroyed()).flatMap((one) => one.mainFrame.framesInSubtree.map((frame) => frame.osProcessId)));
  const isSpared = (contents) => spared().includes(contents);
  function pagePids() {
    const keep = pidsIn(spared());
    return [...pidsIn([...BrowserWindow.getAllWindows().map((window) => window.webContents), ...pages()])].filter((pid) => pid > 0 && !keep.has(pid));
  }
  function signalAll(pids, signal) {
    for (const pid of pids) {
      if (held.has(pid)) continue;
      try {
        process.kill(pid, signal);
      } catch {
      }
    }
  }
  function pausePage() {
    if (stoppedPids.length) return;
    stopLimiter();
    stoppedPids = pagePids();
    signalAll(stoppedPids, "SIGSTOP");
  }
  function resumePage() {
    signalAll(stoppedPids, "SIGCONT");
    stoppedPids = [];
    runLimiter();
  }
  const QUIET_MS = 1500;
  const QUIET_SHORT_MS = 300;
  const STREAM_MS = 2e4;
  const underWay = /* @__PURE__ */ new Map();
  let lastAnswer = 0;
  let watchingRequests = false;
  function watchRequests() {
    if (watchingRequests) return;
    watchingRequests = true;
    const requests = session.defaultSession.webRequest;
    requests.onSendHeaders((details) => {
      underWay.set(details.id, Date.now());
      if (underWay.size > 400) {
        const old = Date.now() - 10 * STREAM_MS;
        for (const [request, since] of underWay) if (since < old) underWay.delete(request);
      }
    });
    const answered = (details) => {
      if (underWay.delete(details.id)) lastAnswer = Date.now();
    };
    requests.onCompleted(answered);
    requests.onErrorOccurred(answered);
  }
  function quietFor(ms) {
    const now = Date.now();
    for (const [request, since] of underWay) {
      if (now - since > 10 * STREAM_MS) underWay.delete(request);
      else if (now - since < STREAM_MS) return false;
    }
    return now - lastAnswer >= ms;
  }
  async function quietMoment(stop) {
    const started = Date.now();
    for (; ; ) {
      const waited = Date.now() - started;
      if (stop() || waited > 3e4 || quietFor(waited > 12e3 ? QUIET_SHORT_MS : QUIET_MS)) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const LIMIT_PERIOD_MS = 100;
  const LIMIT_MIN_RUN_MS = 2;
  const percent = (value) => value > 0 && value < 100 ? value : 100;
  const alwaysPercent = percent(cfg.cpuPercent);
  const awayPercent = cfg.backgroundThrottling ? Math.min(alwaysPercent, percent(cfg.unfocusedCpuPercent)) : alwaysPercent;
  let cpuPercentNow = alwaysPercent;
  let limiterTimer = null;
  let limitedPids = [];
  let quitting = false;
  function stopLimiter() {
    clearTimeout(limiterTimer);
    limiterTimer = null;
    signalAll(limitedPids, "SIGCONT");
    limitedPids = [];
  }
  function runLimiter() {
    stopLimiter();
    if (quitting || cpuPercentNow >= 100 || stoppedPids.length) return;
    const runMs = Math.max(LIMIT_MIN_RUN_MS, LIMIT_PERIOD_MS * cpuPercentNow / 100);
    const periodMs = Math.max(LIMIT_PERIOD_MS, runMs * 100 / cpuPercentNow);
    const slice = () => {
      signalAll(limitedPids, "SIGCONT");
      limitedPids = pagePids();
      limiterTimer = setTimeout(() => {
        signalAll(limitedPids, "SIGSTOP");
        limiterTimer = setTimeout(slice, periodMs - runMs);
      }, runMs);
    };
    slice();
  }
  function setCpuPercent(value) {
    if (value === cpuPercentNow) return;
    cpuPercentNow = value;
    runLimiter();
  }
  function releasePage() {
    quitting = true;
    stopLimiter();
    signalAll(stoppedPids, "SIGCONT");
    stoppedPids = [];
  }
  app.on("before-quit", releasePage);
  process.on("exit", releasePage);
  let watchPage = () => {
  };
  function watchFocus(window) {
    const shown = () => window.webContents;
    const audible = () => [shown(), ...pages()].some((one) => !one.isDestroyed() && one.isCurrentlyAudible());
    if (cfg.pauseWhenUnfocused) watchRequests();
    const GRACE_MS = 3e3;
    let timer = null;
    let pauseTimer = null;
    let slowTimer = null;
    let watchdog = null;
    let idleSince = 0;
    let throttled = false;
    let soundCheck = null;
    let cover = null;
    let round = 0;
    let gone = false;
    let hovered = false;
    let hoverTimer = null;
    const inUse = () => hovered || Boolean(BrowserWindow.getFocusedWindow());
    const SETTLE_MS = 1e4;
    const LOAD_MAX_MS = 6e4;
    let busyUntil = Date.now() + LOAD_MAX_MS;
    const busy = () => Date.now() < busyUntil;
    const watchLoading = (contents) => {
      contents.on("did-start-navigation", (details) => {
        if (!details.isMainFrame || details.isSameDocument) return;
        busyUntil = Date.now() + LOAD_MAX_MS;
        if (throttled) setCpuPercent(alwaysPercent);
      });
      contents.on("did-stop-loading", () => {
        busyUntil = Date.now() + SETTLE_MS;
      });
    };
    watchLoading(shown());
    const COVER_STEP_MS = 1500;
    const withinMoment = (promise) => Promise.race([
      promise.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), COVER_STEP_MS))
    ]);
    const showPicture = async (view, picture, width) => {
      const page = '<body style="margin:0;overflow:hidden"><img id="picture" style="display:block">';
      await view.webContents.loadURL(`data:text/html,${encodeURIComponent(page)}`);
      await view.webContents.executeJavaScript(
        `picture.style.width = '${width}px'; picture.src = ${JSON.stringify(picture.toDataURL())}; picture.decode()`
      );
    };
    const dropCover = (view) => {
      try {
        view.stopCovering?.();
        if (!window.isDestroyed()) window.contentView.removeChildView(view);
        view.webContents.close();
      } catch {
      }
    };
    const pause = async () => {
      if (shown().isDevToolsOpened()) return;
      if (isSpared(shown())) {
        clearTimeout(slowTimer);
        ++round;
        stopLimiter();
        pausePage();
        note("paused, all but the tabs that never sleep (pauseWhenUnfocused)");
        watchdog = setInterval(() => {
          if (window.isDestroyed()) clearInterval(watchdog);
          else if (inUse()) back();
        }, 1e3);
        return;
      }
      if (busy()) {
        pauseTimer = setTimeout(pause, Math.max(1e3, busyUntil - Date.now()));
        return;
      }
      clearTimeout(slowTimer);
      const mine = ++round;
      const overtaken = () => mine !== round || window.isDestroyed();
      stopLimiter();
      const picture = await withinMoment(shown().capturePage());
      if (overtaken()) return;
      if (picture && !picture.isEmpty()) {
        const [width, height] = window.getContentSize();
        const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
        view.setBackgroundColor("#00000000");
        view.setBounds({ x: 0, y: 0, width, height });
        cover = view;
        watchMouse(view.webContents);
        window.contentView.addChildView(view);
        view.stopCovering = coverWindow(window, view);
        await withinMoment(showPicture(view, picture, width));
        if (overtaken()) return;
      }
      await quietMoment(overtaken);
      if (overtaken()) return;
      pausePage();
      note("paused (pauseWhenUnfocused)");
      if (cfg.skipMissedUpdates) dropBacklog();
      watchdog = setInterval(() => {
        if (window.isDestroyed()) clearInterval(watchdog);
        else if (inUse()) back();
      }, 1e3);
    };
    const away = () => {
      gone = true;
      idleSince = Date.now() - GRACE_MS;
      if (awayPercent < alwaysPercent) {
        slowTimer = setTimeout(() => {
          throttled = true;
          const apply = () => setCpuPercent(audible() || busy() ? alwaysPercent : awayPercent);
          apply();
          soundCheck = setInterval(apply, 3e3);
        }, Math.max(0, cfg.slowAfterSeconds * 1e3 - GRACE_MS));
      }
      if (cfg.pauseWhenUnfocused) {
        pauseTimer = setTimeout(pause, Math.max(0, cfg.pauseAfterSeconds * 1e3 - GRACE_MS));
      }
    };
    const dropBacklog = () => spared().length ? Promise.resolve() : session.defaultSession.closeAllConnections().catch(() => {
    });
    const SKIP_AFTER_MS = 3e4;
    const back = async () => {
      gone = false;
      clearTimeout(timer);
      clearTimeout(pauseTimer);
      clearTimeout(slowTimer);
      clearInterval(watchdog);
      watchdog = null;
      const mine = ++round;
      clearInterval(soundCheck);
      const awayMs = idleSince ? Date.now() - idleSince : 0;
      if (cfg.skipMissedUpdates && awayMs >= SKIP_AFTER_MS && (stoppedPids.length || throttled) && !spared().length) {
        note(`back after ${Math.round(awayMs / 1e3)} s: connections closed so the app reconnects (skipMissedUpdates)`);
        await dropBacklog();
        if (mine !== round || window.isDestroyed()) return;
      }
      resumePage();
      if (throttled) {
        throttled = false;
        setCpuPercent(alwaysPercent);
      }
      const idleMs = idleSince ? Date.now() - idleSince : 0;
      idleSince = 0;
      const reloading = cfg.reloadAfterIdleSeconds > 0 && idleMs >= cfg.reloadAfterIdleSeconds * 1e3 && !window.isDestroyed() && !isSpared(shown());
      if (cover) {
        const view = cover;
        cover = null;
        let dropped = false;
        const drop = () => {
          if (dropped) return;
          dropped = true;
          dropCover(view);
        };
        if (reloading) shown().once("did-finish-load", drop);
        setTimeout(drop, reloading ? 1e4 : 300);
      }
      if (reloading) because(`back after ${Math.round(idleMs / 1e3)} s away (reloadAfterIdleSeconds)`) || shown().reloadIgnoringCache();
    };
    const leave = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!window.isDestroyed() && !inUse()) away();
      }, GRACE_MS);
    };
    const DWELL_MS = 250;
    const enter = () => {
      clearTimeout(hoverTimer);
      hoverTimer = null;
      hovered = true;
      clearTimeout(timer);
      if (gone) back();
    };
    const exit = () => {
      clearTimeout(hoverTimer);
      hoverTimer = null;
      if (!hovered) return;
      hovered = false;
      if (!BrowserWindow.getFocusedWindow()) leave();
    };
    function watchMouse(contents) {
      contents.on("input-event", (_event, input) => {
        if (input.type === "mouseLeave") return exit();
        if (hovered || !input.type.startsWith("mouse")) return;
        if (input.type === "mouseWheel" || input.type === "mouseDown") enter();
        else hoverTimer ??= setTimeout(enter, DWELL_MS);
      });
    }
    watchMouse(shown());
    watchPage = (contents) => {
      watchLoading(contents);
      watchMouse(contents);
    };
    for (const one of pages()) if (one !== shown()) watchPage(one);
    window.on("hide", () => {
      exit();
      if (!hovered) leave();
    });
    window.on("minimize", exit);
    window.on("blur", () => {
      if (!hovered) leave();
    });
    window.on("focus", back);
    window.on("restore", back);
    window.on("show", back);
    window.on("close", resumePage);
    window.on("closed", () => {
      clearTimeout(timer);
      clearTimeout(hoverTimer);
      clearTimeout(pauseTimer);
      clearInterval(watchdog);
      clearInterval(soundCheck);
    });
  }
  return {
    watchFocus,
    watchPage: (contents) => watchPage(contents),
    hold: (pids) => pids.forEach((pid) => held.add(pid)),
    unhold: (pids) => pids.forEach((pid) => held.delete(pid)),
    runLimiter,
    resumePage,
    releasePage,
    isQuitting: () => quitting,
    isPaused: () => stoppedPids.length > 0,
    stay: () => {
      quitting = false;
      runLimiter();
    },
    wanted: cfg.pauseWhenUnfocused || cfg.reloadAfterIdleSeconds > 0 || awayPercent < alwaysPercent
  };
};
