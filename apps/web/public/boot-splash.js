(() => {
  // Reloading throws away every download still arriving, and on a phone's
  // mobile connection the app's code alone can take longer than any short
  // deadline: pages that reloaded on a timer started over again and again and
  // never opened. So a load is left alone while it can still finish. It
  // reloads only when a script failed outright, or when no download finished
  // for this long (longer after each reload), and then only once the computer
  // answers.
  const STALL_PATIENCE_MS = [30000, 60000, 120000];
  // How soon to load again after a script failed outright.
  const FAILED_RETRY_MS = [1000, 5000, 15000];
  // The connection or the page coming back usually leaves the old downloads
  // dead, so a load that was already quiet gets only this long to move again.
  const WAKE_GRACE_MS = 8000;
  // The desktop app loads its files from this computer, so quiet means stuck.
  const LOCAL_PATIENCE_MS = 8000;
  const PROBE_PATH = "/.well-known/t3/environment";
  const PROBE_TIMEOUT_MS = 5000;
  const PROBE_INTERVAL_MS = 5000;
  // What a proxy such as Tailscale Serve answers while the app is down.
  const UNREACHABLE_STATUSES = new Set([502, 504]);
  // With no download finishing for this long, a slow load offers Retry.
  const QUIET_MS = 8000;
  // Startup under this long is just the logo; past it, the step shows.
  const SLOW_AFTER_MS = 1500;
  // Once the app is running and waiting for the workspace, it takes
  // over with its own loading states after this long.
  const WORKSPACE_WAIT_MS = 20000;
  // Past this, any unfinished step offers Retry as a way out.
  const STUCK_AFTER_MS = 30000;
  const RETRY_QUERY_KEY = "solla_boot_retry";
  // Where the stalled attempt stopped, carried in the retry URL so the
  // server's request log shows it.
  const STAGE_QUERY_KEY = "solla_boot_stage";
  const RETRY_STORAGE_KEY = "solla:boot-recovery:v1";
  const STAGES = {
    loading: { label: "Loading Solla Code…", step: 1 },
    "signing-in": { label: "Signing in…", step: 2 },
    connecting: { label: "Loading your workspace…", step: 3 },
    opening: { label: "Opening…", step: 4 },
  };
  const STEP_COUNT = 5;

  const bootShell = document.getElementById("boot-shell");
  const bootShellCard = document.getElementById("boot-shell-card");
  const status = document.getElementById("boot-shell-status");
  const progressFill = document.getElementById("boot-shell-progress-fill");
  if (!bootShell || !bootShellCard || !status || !progressFill) return;

  let stage = "loading";
  let finished = false;
  let retryShown = false;

  const render = () => {
    status.textContent = STAGES[stage].label;
    progressFill.style.width = (STAGES[stage].step / STEP_COUNT) * 100 + "%";
  };

  const removeRetryMarker = () => {
    try {
      window.sessionStorage.removeItem(RETRY_STORAGE_KEY);
      const url = new URL(window.location.href);
      if (!url.searchParams.has(RETRY_QUERY_KEY) && !url.searchParams.has(STAGE_QUERY_KEY)) return;
      url.searchParams.delete(RETRY_QUERY_KEY);
      url.searchParams.delete(STAGE_QUERY_KEY);
      window.history.replaceState(window.history.state, "", url);
    } catch {
      // Storage and history can be unavailable in strict private modes.
    }
  };

  // Reloads so far for this load. Older versions stored a word, not a count.
  const readAttempts = () => {
    try {
      const stored = window.sessionStorage.getItem(RETRY_STORAGE_KEY);
      return stored === null ? 0 : Number(stored) || 1;
    } catch {
      return 0;
    }
  };
  const attempts = readAttempts();
  const forAttempt = (steps) => steps[Math.min(attempts, steps.length - 1)];

  const retryWithFreshShell = () => {
    try {
      window.sessionStorage.setItem(RETRY_STORAGE_KEY, String(attempts + 1));
      const url = new URL(window.location.href);
      url.searchParams.set(RETRY_QUERY_KEY, Date.now().toString());
      url.searchParams.set(STAGE_QUERY_KEY, stage);
      window.location.replace(url.toString());
    } catch {
      window.location.reload();
    }
  };

  const showRetry = (message) => {
    if (finished || retryShown) return;
    retryShown = true;
    if (message) {
      bootShell.classList.add("boot-shell-failed");
      status.textContent = message;
    }
    const retry = document.createElement("button");
    retry.id = "boot-shell-retry";
    retry.type = "button";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => {
      // A reload that stalls leaves this page on screen; say it is
      // working, and let a second press start a new attempt.
      retry.disabled = true;
      retry.textContent = "Retrying…";
      window.setTimeout(() => {
        retry.disabled = false;
        retry.textContent = "Retry";
      }, 10000);
      retryWithFreshShell();
    });
    bootShellCard.append(retry);
  };

  const done = () => {
    if (finished) return;
    finished = true;
    progressFill.style.width = "100%";
    removeRetryMarker();
    bootShell.classList.add("boot-shell-leaving");
    window.setTimeout(() => bootShell.remove(), 200);
  };

  const setStage = (next) => {
    if (finished || !STAGES[next] || STAGES[next].step <= STAGES[stage].step) return;
    stage = next;
    if (!retryShown || !bootShell.classList.contains("boot-shell-failed")) render();
    if (next === "connecting") window.setTimeout(done, WORKSPACE_WAIT_MS);
  };

  window.__sollaSplash = { setStage, done };
  const servedOverNetwork = /^https?:/.test(window.location.href);
  const patience = servedOverNetwork ? forAttempt(STALL_PATIENCE_MS) : LOCAL_PATIENCE_MS;
  let lastProgressAt = Date.now();
  let reloadAt = lastProgressAt + patience;
  let scriptFailed = false;
  let watchTimer = 0;
  let probing = false;
  let unanswered = 0;

  // Once the app's code runs it retries its own requests, so a reload could
  // only lose work.
  const waitingForCode = () => !finished && stage === "loading";

  const watch = () => {
    window.clearTimeout(watchTimer);
    watchTimer = window.setTimeout(recoverIfStuck, Math.max(0, reloadAt - Date.now()));
  };

  const computerAnswers = async () => {
    if (!servedOverNetwork) return true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await window.fetch(PROBE_PATH, {
        cache: "no-store",
        signal: controller.signal,
      });
      return !UNREACHABLE_STATUSES.has(response.status);
    } catch {
      return false;
    } finally {
      window.clearTimeout(timeout);
    }
  };

  const recoverIfStuck = async () => {
    // A page in the background waits until it is looked at again.
    if (probing || !waitingForCode() || document.visibilityState !== "visible") return;
    if (Date.now() < reloadAt) return watch();
    probing = true;
    const answers = await computerAnswers();
    probing = false;
    if (!waitingForCode()) return;
    // A download finished while asking: the load is alive after all.
    if (Date.now() < reloadAt) return watch();
    if (answers) return retryWithFreshShell();
    unanswered += 1;
    // One missed answer is ordinary on a weak signal.
    if (unanswered === 2) showRetry("Can’t reach your computer. Trying again…");
    reloadAt = Date.now() + PROBE_INTERVAL_MS;
    watch();
  };

  const noteProgress = () => {
    lastProgressAt = Date.now();
    // Other files arriving can't make up for a script that failed.
    if (!scriptFailed) reloadAt = lastProgressAt + patience;
  };
  try {
    new window.PerformanceObserver((list) => {
      if (list.getEntries().some((entry) => !entry.name.includes(PROBE_PATH))) noteProgress();
    }).observe({ type: "resource" });
  } catch {
    // Without the observer, the deadline counts from the start.
  }
  // Failed downloads don't bubble, but they can be captured on the way down.
  window.addEventListener(
    "error",
    (event) => {
      if (event.target?.tagName !== "SCRIPT" || !waitingForCode()) return;
      scriptFailed = true;
      reloadAt = Date.now() + forAttempt(FAILED_RETRY_MS);
      watch();
    },
    true,
  );
  const wake = () => {
    if (!waitingForCode() || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastProgressAt >= WAKE_GRACE_MS) reloadAt = Math.min(reloadAt, now + WAKE_GRACE_MS);
    watch();
  };
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", wake);
  watch();

  // Runs `handler` once nothing has finished downloading for `ms`.
  const afterStall = (ms, handler) => {
    const check = () => {
      const idle = Date.now() - lastProgressAt;
      if (idle >= ms) handler();
      else window.setTimeout(check, ms - idle);
    };
    window.setTimeout(check, ms);
  };
  render();
  window.setTimeout(() => bootShell.classList.add("boot-shell-slow"), SLOW_AFTER_MS);
  window.setTimeout(() => {
    // Still downloading the app's code: that is progress, not a stuck step.
    if (stage === "loading") afterStall(QUIET_MS, () => showRetry(null));
    else showRetry(null);
  }, STUCK_AFTER_MS);

  // The app's code can arrive while its stylesheet does not: the
  // computer restarting for an update mid-load, or a dead spot on the
  // phone's signal. The page then runs as raw unstyled controls until it
  // is reloaded by hand. A stylesheet that failed has no `sheet`; reload
  // at once, and if that also fails, keep reloading slowly while the
  // page is on screen and at once when the connection or page returns.
  const STYLE_RETRY_KEY = "solla:style-recovery:v1";
  const STYLE_RETRY_COOLDOWN_MS = 60000;
  const STYLE_RETRY_INTERVAL_MS = 15000;
  const stylesMissing = () => {
    if (typeof document.querySelectorAll !== "function") return false;
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      if (!link.sheet) return true;
    }
    return false;
  };
  const reloadForStyles = () => {
    if (document.visibilityState === "visible" && stylesMissing()) window.location.reload();
  };
  const checkStyles = () => {
    if (!stylesMissing()) return;
    let lastAttempt = 0;
    try {
      lastAttempt = Number(window.sessionStorage.getItem(STYLE_RETRY_KEY)) || 0;
      window.sessionStorage.setItem(STYLE_RETRY_KEY, String(Date.now()));
    } catch {
      // Without storage, the slow retry below is the only guard needed.
    }
    if (Date.now() - lastAttempt >= STYLE_RETRY_COOLDOWN_MS) {
      window.location.reload();
      return;
    }
    window.setInterval(reloadForStyles, STYLE_RETRY_INTERVAL_MS);
    window.addEventListener("online", reloadForStyles);
    document.addEventListener("visibilitychange", reloadForStyles);
  };
  if (document.readyState === "complete") checkStyles();
  else window.addEventListener("load", checkStyles);
})();
