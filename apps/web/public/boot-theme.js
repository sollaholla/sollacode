(() => {
  const LIGHT_BACKGROUND = "#fafafa";
  const DARK_BACKGROUND = "#050505";
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  try {
    const storedTheme = window.localStorage.getItem("t3code:theme");
    const theme =
      storedTheme === "light" || storedTheme === "dark" || storedTheme === "system"
        ? storedTheme
        : "system";
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    let isDark = theme === "dark" || (theme === "system" && prefersDark);
    let chromeColor = isDark ? DARK_BACKGROUND : LIGHT_BACKGROUND;
    // A named color theme (Dracula, Nord, ...) caches its variables so
    // the first frame already has its colors. Stale or malformed caches
    // fall back to Solla's own palette.
    const colorTheme = window.localStorage.getItem("t3code:color-theme");
    const rawPaint = colorTheme ? window.localStorage.getItem("t3code:color-theme-paint") : null;
    const paint = rawPaint ? JSON.parse(rawPaint) : null;
    if (
      paint &&
      paint.id === colorTheme &&
      (paint.kind === "light" || paint.kind === "dark") &&
      paint.variables &&
      typeof paint.variables === "object"
    ) {
      const root = document.documentElement;
      for (const name of Object.keys(paint.variables)) {
        const value = paint.variables[name];
        if (name.startsWith("--") && typeof value === "string") {
          root.style.setProperty(name, value);
        }
      }
      root.dataset.colorTheme = paint.id;
      isDark = paint.kind === "dark";
      if (typeof paint.background === "string") chromeColor = paint.background;
      if (typeof paint.foreground === "string") {
        root.style.setProperty("--boot-foreground", paint.foreground);
      }
    }
    document.documentElement.classList.toggle("dark", isDark);
    document.documentElement.style.setProperty("--boot-background", chromeColor);
    document.documentElement.style.backgroundColor = chromeColor;
    themeColorMeta?.setAttribute("content", chromeColor);
  } catch {
    document.documentElement.classList.add("dark");
    document.documentElement.style.backgroundColor = DARK_BACKGROUND;
    themeColorMeta?.setAttribute("content", DARK_BACKGROUND);
  }
})();
