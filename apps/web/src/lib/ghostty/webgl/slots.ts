/**
 * Which GPU slot draws each grid row. A slot holds one row's instance data, written once; the screen row it shows is
 * looked up when the frame is drawn. A scroll hands the engine's rows to the renderer as changed, every one of them, but
 * most are rows already on the GPU one place up or down: a changed row whose content (its key) another changed row's
 * slot already holds takes that slot over, and only rows whose content is nowhere are encoded again.
 */
export class RowSlots {
  /** the slot drawing each grid row; always a permutation of 0..rows-1 */
  private readonly slots: number[];
  /** the key each slot was last written from; null when it holds nothing a row can take over */
  private readonly written: (string | null)[];

  constructor(readonly rows: number) {
    this.slots = Array.from({ length: rows }, (_, y) => y);
    this.written = Array.from({ length: rows }, () => null);
  }

  slotOf(y: number): number { return this.slots[y]!; }

  /**
   * Gives each changed row (`changed`: row to key) a slot: the slot it has when that slot already holds its key, else
   * a slot another changed row gave up that holds the key, else one that must be written. Answers the rows to encode,
   * each with the slot to write, in row order.
   */
  assign(changed: ReadonlyMap<number, string>): [y: number, slot: number][] {
    const pending: number[] = [];
    const free: number[] = [];
    const byKey = new Map<string, number[]>();
    for (const [y, key] of changed) {
      const slot = this.slots[y]!;
      const held = this.written[slot] ?? null;
      if (held === key) continue;
      pending.push(y);
      free.push(slot);
      if (held !== null) (byKey.get(held) ?? byKey.set(held, []).get(held)!).push(slot);
    }
    const taken = new Set<number>();
    const encode: number[] = [];
    for (const y of pending) {
      const slot = byKey.get(changed.get(y)!)?.find((candidate) => !taken.has(candidate));
      if (slot === undefined) { encode.push(y); continue; }
      taken.add(slot);
      this.slots[y] = slot;
    }
    const left = free.filter((slot) => !taken.has(slot));
    const plan: [number, number][] = encode.sort((a, b) => a - b).map((y, i) => [y, left[i]!]);
    for (const [y, slot] of plan) {
      this.slots[y] = slot;
      this.written[slot] = changed.get(y)!;
    }
    return plan;
  }

  /** nothing any slot holds can be taken over: the atlas or the buffers started over */
  reset(): void { this.written.fill(null); }
}

/**
 * The moves (`item` placed before `before`, null for the end) that turn `current` into `expected`, as few as the order
 * allows: the longest run of items already in expected order (not necessarily adjacent) stays, and every other item is
 * placed, from the end, in front of the one that follows it in `expected`. A rotation by k either way costs k moves.
 */
export function orderMoves<T>(current: readonly T[], expected: readonly T[]): [item: T, before: T | null][] {
  const at = new Map<T, number>();
  current.forEach((item, i) => at.set(item, i));
  // the longest increasing run of current positions, read in expected order (patience sorting with back links)
  const tails: number[] = [], back: number[] = new Array<number>(expected.length).fill(-1);
  expected.forEach((item, i) => {
    const position = at.get(item);
    if (position === undefined) return;
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (at.get(expected[tails[middle]!]!)! < position) low = middle + 1;
      else high = middle;
    }
    if (low > 0) back[i] = tails[low - 1]!;
    tails[low] = i;
  });
  const stays = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i !== -1; i = back[i]!) stays.add(i);
  const moves: [T, T | null][] = [];
  for (let i = expected.length - 1; i >= 0; i--) {
    if (!stays.has(i)) moves.push([expected[i]!, expected[i + 1] ?? null]);
  }
  return moves;
}
