// Loads the app's fonts before every browser test, in the same order as `main.tsx`, so layouts are
// measured in the fonts people see. `document.fonts.check` is no proof that a font loaded: it says
// true for a font that was never declared.
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";

for (const family of ["Inter Variable", "JetBrains Mono Variable"]) {
  const faces = await document.fonts.load(`16px "${family}"`).catch((cause: unknown) => {
    throw new Error(`Browser tests could not load the app font "${family}".`, { cause });
  });
  if (faces.length === 0) {
    throw new Error(`Browser tests found no @font-face for the app font "${family}".`);
  }
}
