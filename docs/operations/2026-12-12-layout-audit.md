# Small-window layout audit, 2026-12-12

## Acceptance checks

Keep the whole renderer out of the native caption, including portal dialogs and preview views. Check both ends of the title bar, visible text, neighboring icons, action bounds and expanded pointer targets. Keep actions reachable when space runs out. Exercise resize in both directions, sidebar changes, long labels, display scaling, fullscreen and restore.

## Coverage

- **Window construction.** The main window previously drew into the Windows caption and macOS traffic lights. A close button positioned from the viewport edge could therefore share the system close target. The main window now uses the system frame on both platforms, at the cost of one title bar of vertical space. Linux keeps its overlay. The recovery window and preview picture-in-picture use standard frames. The startup splash and floating voice bubble have no native caption buttons.
- **Chromium component tests.** The Vibe fixture combines 12 projects, large token totals, two hosts, battery, storage, long unbroken labels and refresh. It resizes from 320 to 1920 pixels and back through 639/640/641, 767/768/769, 840, 1024 and 1279/1280/1281. Tests check sibling rectangles, sidebar regions, keyboard focus, button centers and a 36-pixel minimum target envelope. CSS zoom simulates 125%, 150% and 200%. The original side-by-side overlay is exercised with a 138-pixel button strip. Separate tests cover narrow board controls, scrolling, search hit testing, account labels, dialog and sheet titles, close buttons, footer wrapping and the on-screen keyboard.
- **Running web client.** Checked home, the Vibe overview and 19 Settings routes at 320, 375, 640, 768, 840 and 1280 pixels. Measured visible headings, labels, links, inputs and controls after ancestor clipping. Excluded intentional toast overlays. Inspected representative images and rechecked Providers after wrapping the actions. The check covers the visible viewport with isolated development data.
- **Other surfaces.** Inspected chat, tabs, sidebar controls, panels, remote control, startup, preview and modal entry points. The native frame covers all of these independently of route, provider and connection mode. No server or protocol changes. Reviewed shared React Native header, pill, confirmation, approval and anchored-menu layouts. Menu bounds tests include split windows and both sides of the 274-point fit threshold.

## Native caption verification

Run `node apps/desktop/scripts/window-caption-smoke.mjs` on an interactive Windows or macOS desktop. Drag the title bar, click the top-right sheet X at each prompt and finally click the native close button. The isolated Electron window uses the production title bar choice, SheetContent, Button and CSS. The runner checks the client inset and the 36 CSS pixel target envelope. It requires a trusted close-button event and an intact window after each dismissal.

Both Electron 41.5.0 runs used OS pointer input (Win32 and CoreGraphics). Drag moved the minimum window by 30×18 DIP on Windows and 40×24 points on macOS. In every row the sheet button received the click and dismissed only the sheet. After restore a separate click on the Windows caption X or macOS red button closed the window. The table lists outer frame, client size and client top offset in device-independent units. Both displays reported scale factor 1.

| State      | App zoom | Windows frame / client / top | macOS frame / client / top |
| ---------- | -------- | ---------------------------- | -------------------------- |
| Minimum    | 100%     | 840×620 / 824×581 / 31       | 840×620 / 840×588 / 32     |
| Resized    | 125%     | 940×650 / 924×611 / 31       | 940×650 / 940×618 / 32     |
| Maximized  | 150%     | 1040×736 / 1024×697 / 31     | 1920×992 / 1920×960 / 32   |
| Fullscreen | 100%     | 1024×768 / 1024×768 / 0      | 1920×1080 / 1920×1080 / 0  |
| Restored   | 100%     | 940×650 / 924×611 / 31       | 940×650 / 940×618 / 32     |

The maximized Windows frame extended 8 DIP past each side of the display. At minimum the sheet X center was 32 DIP from the frame right and 55 DIP below its top. The expanded target began at 37 DIP, clearing the caption by 6 DIP. With the former overlay the same target began at 6 DIP and intersected the system X.

Chromium keeps one sheet mounted through resize and restore, projects both measured button bounds and the expanded target into frame coordinates, and checks the right Windows strip and left macOS traffic lights. The legacy Windows projection must collide. Both platforms include maximized and fullscreen at the same 1920 width. Desktop unit tests use the production frame choice and round target edges outward at 1×, 1.25×, 1.5× and 2× simulated display scales.

## Remaining verification

The native runs exercised the production overlay in an isolated window. Full packaged sessions, snapping, cross-monitor DPI changes and native minimize actions remain unchecked. Maximize and fullscreen used Electron window commands. Browser simulation does not exercise platform text scaling or accessibility services. Native iOS and Android rendering, screen readers, remote sessions, every tool panel and every authenticated or error state were not exercised. The audit cannot establish that all dynamic combinations are collision-free.
