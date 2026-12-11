import { expect, test } from "bun:test";
import { orderMoves, RowSlots } from "./slots.ts";

const keys = (list: string): Map<number, string> => new Map(list.split("").map((key, y) => [y, key]));
const encoded = (plan: readonly (readonly [number, number])[]) => plan.map(([y]) => y);

test("a first frame encodes every row, each into its own slot", () => {
  const slots = new RowSlots(4);
  const plan = slots.assign(keys("abcd"));
  expect(encoded(plan)).toEqual([0, 1, 2, 3]);
  expect(new Set([0, 1, 2, 3].map((y) => slots.slotOf(y))).size).toBe(4);
});

test("a scroll of k rows keeps the slots of the rows that moved and encodes only the k new rows", () => {
  const slots = new RowSlots(6);
  slots.assign(keys("abcdef"));
  const before = [0, 1, 2, 3, 4, 5].map((y) => slots.slotOf(y));
  const plan = slots.assign(keys("cdefgh"));
  expect(encoded(plan)).toEqual([4, 5]);
  // the rows that moved up two are drawn from the slots they were written into
  expect([0, 1, 2, 3].map((y) => slots.slotOf(y))).toEqual(before.slice(2));
  // the new rows take the slots the rows that left the screen gave up
  expect(new Set(plan.map(([, slot]) => slot))).toEqual(new Set(before.slice(0, 2)));
});

test("a row whose key did not change keeps its slot and is not encoded", () => {
  const slots = new RowSlots(3);
  slots.assign(keys("abc"));
  const slot = slots.slotOf(1);
  expect(slots.assign(new Map([[1, "b"]]))).toEqual([]);
  expect(slots.slotOf(1)).toBe(slot);
});

test("rows that read the same (blank rows) each keep a slot of their own", () => {
  const slots = new RowSlots(5);
  slots.assign(keys("a----"));
  const plan = slots.assign(keys("----b"));
  expect(encoded(plan)).toEqual([4]);
  expect(new Set([0, 1, 2, 3, 4].map((y) => slots.slotOf(y))).size).toBe(5);
});

test("a row changed alone is encoded into its own slot, never one another row still shows", () => {
  const slots = new RowSlots(3);
  slots.assign(keys("abc"));
  const shown = [0, 2].map((y) => slots.slotOf(y));
  const plan = slots.assign(new Map([[1, "a"]]));
  expect(plan).toEqual([[1, slots.slotOf(1)]]);
  expect(shown).not.toContain(slots.slotOf(1));
});

test("after a reset every changed row is encoded again", () => {
  const slots = new RowSlots(3);
  slots.assign(keys("abc"));
  slots.reset();
  expect(encoded(slots.assign(keys("abc")))).toEqual([0, 1, 2]);
});

test("the moves that put row elements in a new order: a rotation by k moves k elements", () => {
  const apply = (current: string[], expected: string[]): { order: string[]; moved: number } => {
    const order = [...current];
    const moves = orderMoves(order, expected);
    for (const [item, before] of moves) {
      order.splice(order.indexOf(item), 1);
      order.splice(before === null ? order.length : order.indexOf(before), 0, item);
    }
    return { order, moved: moves.length };
  };
  const rows = "abcdefghij".split("");
  const rotated = [...rows.slice(3), ...rows.slice(0, 3)];
  expect(apply(rows, rotated)).toEqual({ order: rotated, moved: 3 });
  // the other way round (a scroll down on screen): the last element moves to the front, alone
  const back = [...rows.slice(-1), ...rows.slice(0, -1)];
  expect(apply(rows, back)).toEqual({ order: back, moved: 1 });
  const backThree = [...rows.slice(-3), ...rows.slice(0, -3)];
  expect(apply(rows, backThree)).toEqual({ order: backThree, moved: 3 });
  expect(apply(rows, rows)).toEqual({ order: rows, moved: 0 });
  const shuffled = "jbhadgcfie".split("");
  expect(apply(rows, shuffled).order).toEqual(shuffled);
});
