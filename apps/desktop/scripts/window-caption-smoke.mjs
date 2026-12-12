// Run with Node on an interactive desktop. This opens a temporary Electron window.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeOS from "node:os";

async function checkCaption() {
  const { app, BrowserWindow } = await import("electron");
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
  // Reproduce the app close target at the extreme right and a menu at the left.
  const markup = `<style>button{position:fixed;top:0;width:36px;height:36px}</style>
    <button style="left:0">Menu</button><button style="right:0">X</button>
    <script>document.onclick = event => document.title = event.target.textContent</script>`;
  await window.loadURL("data:text/html," + encodeURIComponent(markup));
  window.show();

  async function verify(state) {
    const frame = window.getBounds();
    const client = window.getContentBounds();
    const inset = client.y - frame.y;
    if (state !== "fullscreen") NodeAssert.ok(inset > 0, state + ": caption overlaps client");
    // Native fullscreen events can arrive before Chromium gets its resize.
    await window.webContents.executeJavaScript(`new Promise(resolve => {
      function ready() {
        if (Math.abs(innerWidth - ${client.width}) > 1 || Math.abs(innerHeight - ${client.height}) > 1) return;
        removeEventListener("resize", ready);
        requestAnimationFrame(() => resolve(true));
      }
      addEventListener("resize", ready);
      ready();
    })`);
    const buttons = await window.webContents
      .executeJavaScript(`Array.from(document.querySelectorAll("button"),
      button => ({ label: button.textContent, ...button.getBoundingClientRect().toJSON() }))`);
    NodeAssert.equal(buttons.length, 2);
    for (const { label, left, top, right, bottom } of buttons) {
      NodeAssert.ok(left >= 0 && right <= client.width + 1 && top >= 0 && bottom <= client.height);
      const point = {
        x: Math.floor((left + right) / 2),
        y: Math.floor((top + bottom) / 2),
        button: "left",
        clickCount: 1,
      };
      const clicked = NodeEvents.once(window.webContents, "page-title-updated");
      window.webContents.sendInputEvent({ type: "mouseDown", ...point });
      window.webContents.sendInputEvent({ type: "mouseUp", ...point });
      NodeAssert.equal((await clicked)[1], label);
    }
    console.log(state, frame.width, frame.height, "caption inset", inset);
  }

  await verify("minimum");
  window.setSize(1120, 740);
  await verify("resized");
  const maximized = NodeEvents.once(window, "maximize");
  window.maximize();
  await maximized;
  await verify("maximized");
  const restored = NodeEvents.once(window, "unmaximize");
  window.unmaximize();
  await restored;
  const entered = NodeEvents.once(window, "enter-full-screen");
  window.setFullScreen(true);
  await entered;
  await verify("fullscreen");
  const exited = NodeEvents.once(window, "leave-full-screen");
  window.setFullScreen(false);
  await exited;
  await verify("restored");
  window.destroy();
}

if (NodeProcess.versions.electron) {
  const { app } = await import("electron");
  // Electron waits for ESM evaluation before emitting ready.
  void checkCaption().then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
} else {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Electron launcher outside the app runtime.
  const hostPlatform = NodeOS.platform();
  NodeAssert.ok(["darwin", "win32"].includes(hostPlatform), "Run on macOS or Windows");
  const { getWindowTitleBarOptions } = await import("../src/window/DesktopWindowGeometry.ts");
  const { default: electron } = await import("electron");
  const profile = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".caption-"));
  try {
    NodeChildProcess.execFileSync(
      electron,
      [
        "--user-data-dir=" + profile,
        import.meta.filename,
        getWindowTitleBarOptions(true, hostPlatform).titleBarStyle,
      ],
      { stdio: "inherit", timeout: 30000 },
    );
  } finally {
    NodeFS.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
