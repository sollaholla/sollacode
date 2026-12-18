// Interactive test. Use the native title bar to drag, then click each sheet X,
// then close the window using the system button. Never inject renderer clicks.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeOS from "node:os";

async function checkCaption() {
  const { app, BrowserWindow, screen } = await import("electron");
  await app.whenReady();
  const titleBarStyle = NodeProcess.argv.at(-1);
  NodeAssert.equal(titleBarStyle, "default");
  const window = new BrowserWindow({
    width: 840,
    height: 620,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle,
  });
  const page = window.webContents;
  const fixture = NodePath.join(import.meta.dirname, "bundle/test/caption.html");
  await window.loadFile(fixture);
  window.show();
  window.focus();
  const initial = window.getBounds();
  console.log("Drag the native title bar", initial, "PID", NodeProcess.pid);
  await NodeEvents.once(window, "moved");
  NodeAssert.notDeepEqual(initial, window.getBounds());
  console.log("drag", initial, window.getBounds());

  async function verify(state, zoom) {
    if (state !== "minimum") await window.loadFile(fixture);
    page.setZoomFactor(zoom);
    const frame = window.getBounds();
    const client = window.getContentBounds();
    const inset = client.y - frame.y;
    if (state !== "fullscreen") NodeAssert.ok(inset > 0, state + ": caption overlaps client");
    const close = await page.executeJavaScript(`new Promise(resolve => {
      function ready() {
        const button = document.querySelector('[data-slot="sheet-popup"] button[aria-label="Close"]');
        if (!button || Math.abs(innerWidth * devicePixelRatio / ${screen.getDisplayMatching(frame).scaleFactor} - ${client.width}) > 2 || document.getAnimations().some(a=>a.playState==="running")) {
          requestAnimationFrame(ready);
          return;
        }
        const rect = button.getBoundingClientRect();
        if (rect.right>innerWidth+1 || rect.width===0) return requestAnimationFrame(ready);
        resolve(rect.toJSON());
      }
      requestAnimationFrame(ready);
    })`);
    const x = client.x + (close.left + close.width / 2) * zoom;
    const y = client.y + (close.top + close.height / 2) * zoom;
    const radius = (Math.max(36, close.width, close.height) / 2) * zoom;
    NodeAssert.ok(y - radius >= client.y && x + radius <= client.x + client.width + 1);
    console.log(
      state,
      frame,
      client,
      "zoom",
      zoom,
      "scale",
      screen.getDisplayMatching(frame).scaleFactor,
      "click sheet X",
      x,
      y,
    );
    const dismissed = NodeEvents.once(page, "page-title-updated");
    NodeAssert.equal((await dismissed)[1], "Sheet dismissed");
    NodeAssert.ok(!window.isDestroyed());
    console.log("sheet closed", state);
  }
  await verify("minimum", 1);
  window.setSize(940, 650);
  window.center();
  await verify("resized", 1.25);
  const maximized = NodeEvents.once(window, "maximize");
  window.maximize();
  await maximized;
  await verify("maximized", 1.5);
  const restored = NodeEvents.once(window, "unmaximize");
  window.unmaximize();
  await restored;
  const entered = NodeEvents.once(window, "enter-full-screen");
  window.setFullScreen(true);
  await entered;
  await verify("fullscreen", 1);
  const exited = NodeEvents.once(window, "leave-full-screen");
  window.setFullScreen(false);
  await exited;
  await verify("restored", 1);
  console.log("Click the native window close button", window.getBounds());
  await NodeEvents.once(window, "closed");
  console.log("native window closed");
}

if (NodeProcess.versions.electron) {
  const { app } = await import("electron");
  // Let the closed assertion finish before Electron quits on Windows.
  app.on("window-all-closed", () => {
    /* checkCaption owns the exit code */
  });
  // Electron waits for ESM evaluation before emitting ready.
  void checkCaption().then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
} else {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher outside the app runtime.
  const hostPlatform = NodeOS.platform();
  NodeAssert.ok(["darwin", "win32"].includes(hostPlatform));
  const { getWindowTitleBarOptions } = await import("../src/window/DesktopWindowGeometry.ts");
  const { buildCaption } = await import("../../web/test/buildCaption.mjs");
  const { default: electron } = await import("electron");
  const temp = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".caption-"));
  try {
    await buildCaption(NodePath.join(temp, "bundle"));
    const script = NodePath.join(temp, "probe.mjs");
    NodeFS.copyFileSync(import.meta.filename, script);
    NodeChildProcess.execFileSync(
      electron,
      [
        "--user-data-dir=" + NodePath.join(temp, "profile"),
        script,
        getWindowTitleBarOptions(true, hostPlatform).titleBarStyle,
      ],
      { stdio: "inherit", timeout: 120000 },
    );
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
