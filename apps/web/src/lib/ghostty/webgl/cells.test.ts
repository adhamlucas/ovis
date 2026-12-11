import { expect, test } from "bun:test";
import { shownCells } from "./cells.ts";

test("a cell inside the grid shows all its columns", () => {
  expect(shownCells(0, 1, 80)).toBe(1);
  expect(shownCells(78, 2, 80)).toBe(2);
});

test("a wide cell that starts on the last column shows the half that fits, as the DOM rows clip it", () => {
  expect(shownCells(79, 2, 80)).toBe(1);
});

test("a cell past the grid's last column shows nothing", () => {
  expect(shownCells(80, 1, 80)).toBe(0);
  expect(shownCells(81, 2, 80)).toBe(0);
});
