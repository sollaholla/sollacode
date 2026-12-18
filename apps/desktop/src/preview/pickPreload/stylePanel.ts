import {
  discoverPageFontFamilies,
  discoverRootCssVariables,
  extractElementClassNames,
  normalizeCssLengthInput,
  parsePositivePxValue,
  type DiscoveredCssVariables,
} from "../styleTweakerDiscovery.ts";

import {
  createButton,
  createField,
  createStyleSection,
  createSvgIcon,
  createUnitInput,
  styleControl,
} from "./overlayDom.ts";
import { nextId, PRIMARY, type AnnotationClassNames, type SelectedElement } from "./types.ts";

export interface AnnotationStylePanelOptions {
  readonly stylePanel: HTMLDivElement;
  readonly classes: AnnotationClassNames;
  readonly selected: ReadonlyMap<Element, SelectedElement>;
  readonly setStyleForSelected: (property: string, value: string) => void;
  readonly queueEditorLayout: () => void;
}

export function createAnnotationStylePanel(options: AnnotationStylePanelOptions): {
  readonly syncStyleControls: () => void;
} {
  const { stylePanel, classes, selected, setStyleForSelected, queueEditorLayout } = options;

  const classesSection = document.createElement("section");
  classesSection.className = classes.classesSection;
  const classesHeading = document.createElement("div");
  classesHeading.className = classes.classesHeading;
  classesHeading.textContent = "Classes";
  const classesList = document.createElement("div");
  classesList.className = classes.classesList;
  classesSection.append(classesHeading, classesList);

  const layoutSection = createStyleSection(classes);
  const textSection = createStyleSection(classes);
  const colorsSection = createStyleSection(classes);
  const bordersSection = createStyleSection(classes);
  const sizingSection = createStyleSection(classes);
  stylePanel.append(
    classesSection,
    layoutSection,
    textSection,
    colorsSection,
    bordersSection,
    sizingSection,
  );

  const colorVarDatalistId = nextId("t3-color-vars");
  const lengthVarDatalistId = nextId("t3-length-vars");
  const colorVarDatalist = document.createElement("datalist");
  colorVarDatalist.id = colorVarDatalistId;
  const lengthVarDatalist = document.createElement("datalist");
  lengthVarDatalist.id = lengthVarDatalistId;
  stylePanel.append(colorVarDatalist, lengthVarDatalist);

  let discoveredVars: DiscoveredCssVariables | null = null;
  let activeColorTarget: {
    readonly property: string;
    readonly text: HTMLInputElement;
    readonly color: HTMLInputElement;
    readonly control: HTMLDivElement;
  } | null = null;
  const colorControlRows: Array<{
    readonly property: string;
    readonly text: HTMLInputElement;
    readonly color: HTMLInputElement;
    readonly control: HTMLDivElement;
  }> = [];

  const setActiveColorTarget = (
    target: {
      readonly property: string;
      readonly text: HTMLInputElement;
      readonly color: HTMLInputElement;
      readonly control: HTMLDivElement;
    } | null,
  ): void => {
    activeColorTarget = target;
    for (const candidate of colorControlRows) {
      const isSelected = target !== null && candidate.control === target.control;
      candidate.control.classList.toggle(classes.colorControlActiveBorder, isSelected);
      candidate.control.classList.toggle(classes.colorControlInactiveBorder, !isSelected);
    }
  };

  const colorTokenBar = document.createElement("div");
  colorTokenBar.className = classes.colorTokenBarHidden;

  const populateDiscoveredCssVars = (): void => {
    if (discoveredVars !== null) return;
    const rootStyle = getComputedStyle(document.documentElement);
    discoveredVars = discoverRootCssVariables({
      styleSheets: document.styleSheets,
      resolveVariable: (name) => rootStyle.getPropertyValue(name),
    });

    colorVarDatalist.replaceChildren();
    for (const token of discoveredVars.colors) {
      const option = document.createElement("option");
      option.value = `var(${token.name})`;
      option.label = `${token.name} (${token.resolvedValue})`;
      colorVarDatalist.appendChild(option);
    }

    lengthVarDatalist.replaceChildren();
    for (const token of discoveredVars.lengths) {
      const option = document.createElement("option");
      option.value = `var(${token.name})`;
      option.label = `${token.name} (${token.resolvedValue})`;
      lengthVarDatalist.appendChild(option);
    }

    colorTokenBar.replaceChildren();
    const swatchTokens = discoveredVars.colors.slice(0, 16);
    if (swatchTokens.length > 0) {
      colorTokenBar.className = classes.colorTokenBarVisible;
      for (const token of swatchTokens) {
        const swatch = document.createElement("button");
        swatch.type = "button";
        swatch.title = `${token.name}: ${token.resolvedValue}`;
        swatch.setAttribute("aria-label", `Apply ${token.name}`);
        swatch.className = classes.colorSwatch;
        swatch.style.background = token.resolvedValue;
        swatch.addEventListener("click", () => {
          const target = activeColorTarget ?? backgroundColor;
          const expr = `var(${token.name})`;
          target.text.value = expr;
          setStyleForSelected(target.property, expr);
          if (/^#[0-9a-f]{6}$/i.test(token.resolvedValue)) {
            target.color.value = token.resolvedValue;
          }
        });
        colorTokenBar.appendChild(swatch);
      }
    }
  };

  // Layout controls (display + flex alignment)
  const displaySelect = document.createElement("select");
  for (const value of ["block", "flex", "inline-flex", "grid", "inline-block", "inline", "none"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    displaySelect.appendChild(option);
  }
  const flexControls = document.createElement("div");
  flexControls.className = classes.flexControls;
  const updateFlexControlsVisibility = (displayValue: string): void => {
    const isFlex = displayValue === "flex" || displayValue === "inline-flex";
    flexControls.style.display = isFlex ? "grid" : "none";
  };
  displaySelect.addEventListener("change", () => {
    setStyleForSelected("display", displaySelect.value);
    updateFlexControlsVisibility(displaySelect.value);
    queueEditorLayout();
  });
  layoutSection.appendChild(createField(classes, "Display", displaySelect));

  const createLayoutSelect = (
    labelText: string,
    property: string,
    selectOptions: ReadonlyArray<string>,
  ): HTMLSelectElement => {
    const select = document.createElement("select");
    for (const value of selectOptions) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    }
    select.addEventListener("change", () => setStyleForSelected(property, select.value));
    flexControls.appendChild(createField(classes, labelText, select));
    return select;
  };
  const flexDirection = createLayoutSelect("Direction", "flex-direction", [
    "row",
    "column",
    "row-reverse",
    "column-reverse",
  ]);
  const justifyContent = createLayoutSelect("Justify", "justify-content", [
    "flex-start",
    "center",
    "flex-end",
    "space-between",
    "space-around",
    "space-evenly",
  ]);
  const alignItems = createLayoutSelect("Align", "align-items", [
    "stretch",
    "flex-start",
    "center",
    "flex-end",
    "baseline",
  ]);
  const flexWrap = createLayoutSelect("Wrap", "flex-wrap", ["nowrap", "wrap", "wrap-reverse"]);
  layoutSection.appendChild(flexControls);

  const fontFamily = document.createElement("select");
  const populateFontOptions = (computedFontFamily: string | null): void => {
    const families = discoverPageFontFamilies({
      documentFonts: typeof document.fonts !== "undefined" ? document.fonts : null,
      computedFontFamily,
    });
    fontFamily.replaceChildren();
    for (const value of families) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value.length > 36 ? `${value.slice(0, 35)}…` : value;
      fontFamily.appendChild(option);
    }
  };
  populateFontOptions(null);
  fontFamily.addEventListener("change", () => setStyleForSelected("font-family", fontFamily.value));
  textSection.appendChild(createField(classes, "Font", fontFamily));

  const fontSize = createUnitInput("px", "16px / 1rem");
  fontSize.setAttribute("list", lengthVarDatalistId);
  fontSize.addEventListener("change", () => {
    const normalized = normalizeCssLengthInput(fontSize.value, "px");
    if (normalized) {
      fontSize.value = normalized;
      setStyleForSelected("font-size", normalized);
    }
  });
  textSection.appendChild(createField(classes, "Font size", fontSize));

  const fontWeight = document.createElement("select");
  for (const value of ["300", "400", "500", "600", "700", "800", "900"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    fontWeight.appendChild(option);
  }
  fontWeight.addEventListener("change", () => setStyleForSelected("font-weight", fontWeight.value));
  textSection.appendChild(createField(classes, "Font weight", fontWeight));

  const lineHeight = document.createElement("input");
  lineHeight.type = "text";
  lineHeight.placeholder = "normal / 1.4";
  lineHeight.addEventListener("change", () => {
    if (lineHeight.value.trim()) setStyleForSelected("line-height", lineHeight.value.trim());
  });
  textSection.appendChild(createField(classes, "Line height", lineHeight));

  const createColorRow = (
    labelText: string,
    property: string,
    section: HTMLElement,
  ): {
    row: HTMLLabelElement;
    color: HTMLInputElement;
    text: HTMLInputElement;
    property: string;
    control: HTMLDivElement;
  } => {
    const row = document.createElement("label");
    row.className = classes.colorRow;
    const label = document.createElement("span");
    label.textContent = labelText;
    const control = document.createElement("div");
    control.className = classes.colorControl;
    const color = document.createElement("input");
    color.type = "color";
    color.setAttribute("aria-label", labelText);
    color.style.cssText =
      "width:20px;height:20px;padding:0;border:0;border-radius:5px;overflow:hidden;background:transparent;cursor:pointer";
    const text = document.createElement("input");
    text.type = "text";
    text.setAttribute("list", colorVarDatalistId);
    text.setAttribute("aria-label", `${labelText} value`);
    text.className = classes.colorTextInput;
    const entry = { property, text, color, control };
    colorControlRows.push(entry);
    const markActive = (): void => {
      setActiveColorTarget(entry);
    };
    color.addEventListener("focus", markActive);
    text.addEventListener("focus", markActive);
    color.addEventListener("input", () => {
      markActive();
      text.value = color.value;
      setStyleForSelected(property, color.value);
    });
    text.addEventListener("change", () => {
      markActive();
      const value = text.value.trim();
      if (!value) return;
      setStyleForSelected(property, value);
      if (/^#[0-9a-f]{6}$/i.test(value)) color.value = value;
    });
    control.append(color, text);
    row.append(label, control);
    section.appendChild(row);
    return { row, color, text, property, control };
  };

  const textColor = createColorRow("Text color", "color", colorsSection);
  const backgroundColor = createColorRow("Background", "background-color", colorsSection);
  setActiveColorTarget({
    property: backgroundColor.property,
    text: backgroundColor.text,
    color: backgroundColor.color,
    control: backgroundColor.control,
  });
  colorsSection.appendChild(colorTokenBar);

  const opacity = document.createElement("input");
  opacity.type = "range";
  opacity.min = "0";
  opacity.max = "1";
  opacity.step = "0.05";
  opacity.value = "1";
  opacity.style.accentColor = PRIMARY;
  opacity.addEventListener("input", () => setStyleForSelected("opacity", opacity.value));
  colorsSection.appendChild(createField(classes, "Opacity", opacity));

  const radius = createUnitInput("px", "0px / var(--radius)");
  radius.setAttribute("list", lengthVarDatalistId);
  radius.addEventListener("change", () => {
    const normalized = normalizeCssLengthInput(radius.value, "px");
    if (normalized) {
      radius.value = normalized;
      setStyleForSelected("border-radius", normalized);
    }
  });
  bordersSection.appendChild(createField(classes, "Radius", radius));

  const borderColor = createColorRow("Border color", "border-color", bordersSection);

  const borderWidth = createUnitInput("px", "0px");
  borderWidth.setAttribute("list", lengthVarDatalistId);
  borderWidth.addEventListener("change", () => {
    const normalized = normalizeCssLengthInput(borderWidth.value, "px");
    if (normalized) {
      borderWidth.value = normalized;
      setStyleForSelected("border-style", "solid");
      setStyleForSelected("border-width", normalized);
    }
  });
  bordersSection.appendChild(createField(classes, "Border width", borderWidth));

  const dimensions = document.createElement("div");
  dimensions.style.cssText =
    "display:grid;grid-template-columns:82px minmax(0,1fr);gap:8px;align-items:center";
  const dimensionLabel = document.createElement("div");
  dimensionLabel.className = classes.dimensionLabel;
  const widthHeading = document.createElement("span");
  widthHeading.textContent = "Width";
  const heightHeading = document.createElement("span");
  heightHeading.textContent = "Height";
  dimensionLabel.append(widthHeading, heightHeading);
  const dimensionControls = document.createElement("div");
  dimensionControls.style.cssText = "position:relative;display:grid;gap:3px;padding-left:28px";
  const widthInput = createUnitInput("px", "auto / 100%");
  const heightInput = createUnitInput("px", "auto / 12rem");
  widthInput.setAttribute("list", lengthVarDatalistId);
  heightInput.setAttribute("list", lengthVarDatalistId);
  styleControl(classes, widthInput);
  styleControl(classes, heightInput);
  const aspectLock = createButton(classes, "", "Lock aspect ratio");
  aspectLock.setAttribute("aria-pressed", "true");
  aspectLock.style.cssText +=
    ";position:absolute;left:0;top:50%;transform:translateY(-50%);width:24px;height:38px;padding:0";
  aspectLock.className += classes.aspectLockExtra;
  dimensionControls.append(widthInput, heightInput, aspectLock);
  dimensions.append(dimensionLabel, dimensionControls);
  sizingSection.appendChild(dimensions);

  let aspectLocked = true;
  let aspectRatio = 1;
  const refreshAspectButton = (): void => {
    aspectLock.replaceChildren(
      createSvgIcon(
        aspectLocked
          ? "M8 6.5 9.5 5A3.5 3.5 0 0 1 14.5 10l-1.5 1.5M12 13.5 10.5 15A3.5 3.5 0 0 1 5.5 10L7 8.5M7.5 12.5l5-5"
          : "m6 6 8 8M8 6.5 9.5 5A3.5 3.5 0 0 1 14 9M12 13.5 10.5 15A3.5 3.5 0 0 1 6 11",
        14,
        1.7,
      ),
    );
    aspectLock.setAttribute("aria-pressed", String(aspectLocked));
    aspectLock.classList.toggle(classes.aspectLockedBg, aspectLocked);
    aspectLock.classList.toggle(classes.aspectLockedText, aspectLocked);
    aspectLock.classList.toggle(classes.aspectUnlockedBg, !aspectLocked);
    aspectLock.classList.toggle(classes.aspectUnlockedText, !aspectLocked);
  };
  aspectLock.addEventListener("click", () => {
    aspectLocked = !aspectLocked;
    refreshAspectButton();
  });
  widthInput.addEventListener("change", () => {
    const normalized = normalizeCssLengthInput(widthInput.value, "px");
    if (!normalized) return;
    widthInput.value = normalized;
    setStyleForSelected("width", normalized);
    const pxWidth = parsePositivePxValue(normalized);
    if (aspectLocked && pxWidth !== null && aspectRatio > 0) {
      const height = Math.max(1, Math.round(pxWidth / aspectRatio));
      heightInput.value = `${height}px`;
      setStyleForSelected("height", `${height}px`);
    }
  });
  heightInput.addEventListener("change", () => {
    const normalized = normalizeCssLengthInput(heightInput.value, "px");
    if (!normalized) return;
    heightInput.value = normalized;
    setStyleForSelected("height", normalized);
    const pxHeight = parsePositivePxValue(normalized);
    if (aspectLocked && pxHeight !== null && aspectRatio > 0) {
      const width = Math.max(1, Math.round(pxHeight * aspectRatio));
      widthInput.value = `${width}px`;
      setStyleForSelected("width", `${width}px`);
    }
  });
  refreshAspectButton();

  const addSpacingField = (
    label: string,
    property: string,
    placeholder: string,
  ): HTMLInputElement => {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.setAttribute("list", lengthVarDatalistId);
    input.addEventListener("change", () => {
      if (input.value.trim()) setStyleForSelected(property, input.value.trim());
    });
    sizingSection.appendChild(createField(classes, label, input));
    return input;
  };
  const padding = addSpacingField("Padding", "padding", "0 0 0 0");
  const margin = addSpacingField("Margin", "margin", "0 0 0 0");
  const gap = addSpacingField("Gap", "gap", "0px");

  const syncSelectOption = (select: HTMLSelectElement, value: string, fallback: string): void => {
    const hasOption = Array.from(select.options).some((option) => option.value === value);
    select.value = hasOption ? value : fallback;
  };

  const syncStyleControls = (): void => {
    const first = selected.values().next().value as SelectedElement | undefined;
    if (!first) return;
    populateDiscoveredCssVars();
    const computed = getComputedStyle(first.element);
    const rect = first.element.getBoundingClientRect();

    const classNames = extractElementClassNames(first.element.classList);
    classesList.replaceChildren();
    if (classNames.length > 0) {
      classesSection.style.display = "grid";
      const visibleClasses = classNames.slice(0, 10);
      for (const cls of visibleClasses) {
        const chip = document.createElement("span");
        chip.className = classes.classChip;
        chip.textContent = `.${cls}`;
        chip.title = `.${cls}`;
        classesList.appendChild(chip);
      }
      if (classNames.length > visibleClasses.length) {
        const more = document.createElement("span");
        more.className = classes.classMore;
        more.textContent = `+${classNames.length - visibleClasses.length}`;
        classesList.appendChild(more);
      }
    } else {
      classesSection.style.display = "none";
    }

    syncSelectOption(displaySelect, computed.display, "block");
    updateFlexControlsVisibility(computed.display);
    syncSelectOption(flexDirection, computed.flexDirection, "row");
    syncSelectOption(justifyContent, computed.justifyContent, "flex-start");
    syncSelectOption(alignItems, computed.alignItems, "stretch");
    syncSelectOption(flexWrap, computed.flexWrap, "nowrap");

    populateFontOptions(computed.fontFamily);
    syncSelectOption(fontFamily, computed.fontFamily, "inherit");

    aspectRatio = rect.height > 0 ? rect.width / rect.height : 1;
    widthInput.value = `${Math.round(rect.width)}px`;
    heightInput.value = `${Math.round(rect.height)}px`;
    fontSize.value = computed.fontSize || "16px";
    fontWeight.value = computed.fontWeight.match(/^[0-9]+$/) ? computed.fontWeight : "400";
    lineHeight.value = computed.lineHeight;
    textColor.text.value = computed.color;
    backgroundColor.text.value = computed.backgroundColor;
    borderColor.text.value = computed.borderColor;
    opacity.value = computed.opacity;
    radius.value = computed.borderRadius || "0px";
    borderWidth.value = computed.borderWidth || "0px";
    padding.value = computed.padding;
    margin.value = computed.margin;
    gap.value = computed.gap === "normal" ? "0px" : computed.gap;
  };

  return { syncStyleControls };
}
