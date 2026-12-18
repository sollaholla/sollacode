import { expect, it } from "vite-plus/test";
import { vibeHeaderLayout } from "./vibeHeaderLayout";

it.each([
  [840, 0, 0, true],
  [304, 1, 0, false],
  [319, 1, 0, false],
  [320, 1, 1, false],
  [321, 1, 1, false],
  [519, 2, 0, false],
  [520, 2, 1, false],
  [521, 2, 1, false],
  [631, 1, 1, false],
  [632, 1, 1, true],
  [633, 1, 1, true],
  [815, 2, 1, false],
  [816, 2, 1, true],
  [817, 2, 1, true],
  [1119, 2, 1, true],
  [1120, 2, 2, true],
  [1121, 2, 2, true],
  [1440, 3, 1, true],
] as const)("fits a %i px row with %i hosts", (width, hosts, storageSlots, inlineSummary) => {
  expect(vibeHeaderLayout(width, hosts)).toEqual({ storageSlots, inlineSummary });
});
