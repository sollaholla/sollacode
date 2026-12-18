(() => {
  // Before the app's code runs, a load with no download finishing for
  // this long gets one automatic reload. It counts from the last finished
  // download, not from the start: on a phone's 3G link the scripts alone
  // take longer than this, and a fixed deadline reloaded a load that was
  // still arriving, then gave up with "did not finish loading".
  const BOOT_TIMEOUT_MS = 8000;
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

  const retryWithFreshShell = () => {
    try {
      window.sessionStorage.setItem(RETRY_STORAGE_KEY, "attempted");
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

  // A load that failed twice is usually the computer restarting for an
  // update, or a dead spot on the phone's signal: both pass on their
  // own. Keep trying, slowly while the page is on screen and at once
  // when the connection or the page comes back, rather than waiting for
  // a tap on Retry.
  const AUTO_RETRY_INTERVAL_MS = 15000;
  const keepRetrying = () => {
    const retryIfVisible = () => {
      if (!finished && document.visibilityState === "visible") retryWithFreshShell();
    };
    window.setInterval(retryIfVisible, AUTO_RETRY_INTERVAL_MS);
    window.addEventListener("online", retryIfVisible);
    document.addEventListener("visibilitychange", retryIfVisible);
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
  let lastProgressAt = Date.now();
  try {
    new window.PerformanceObserver(() => {
      lastProgressAt = Date.now();
    }).observe({ type: "resource" });
  } catch {
    // Without the observer, the deadline counts from the start.
  }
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
    if (stage === "loading") afterStall(BOOT_TIMEOUT_MS, () => showRetry(null));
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
    window.setInterval(reloadForStyles, AUTO_RETRY_INTERVAL_MS);
    window.addEventListener("online", reloadForStyles);
    document.addEventListener("visibilitychange", reloadForStyles);
  };
  if (document.readyState === "complete") checkStyles();
  else window.addEventListener("load", checkStyles);

  afterStall(BOOT_TIMEOUT_MS, () => {
    // Once the app's code runs it retries its own requests; reloading
    // then only throws away downloads that are still arriving.
    if (finished || stage !== "loading") return;
    let alreadyRetried = false;
    try {
      alreadyRetried = window.sessionStorage.getItem(RETRY_STORAGE_KEY) === "attempted";
    } catch {
      // A cache-busting retry is still safe when storage is unavailable.
    }
    if (alreadyRetried) {
      showRetry("Solla Code did not finish loading.");
      keepRetrying();
      return;
    }
    retryWithFreshShell();
  });
})();
