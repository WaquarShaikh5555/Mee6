/**
 * Manual Double Print — the page planner.
 *
 * A printer without a duplex unit can still print both sides: pass one prints
 * one side of every sheet, the person reloads the stack, pass two prints the
 * other side. Which pages go in which pass, and in what order, is arithmetic
 * over how the tray stacks output and how the stack is turned between passes
 * — so both are inputs here, not assumptions.
 *
 * The model, proved sheet-by-sheet by the physical simulation in
 * `__tests__/printDuplex.test.ts` (stacking, turning, refeeding, reading the
 * result — for every binding × output × reload combination):
 *
 *  - Sheets pair consecutive pages: (1,2), (3,4), … — page 2k−1 fronts
 *    sheet k, page 2k backs it. An odd last page leaves that back blank, and
 *    the blank still prints as an empty sheet so both passes feed the same
 *    paper. A selection keeps only the pages asked for; a sheet whose partner
 *    was not selected prints that side blank.
 *  - Pass two feeds in reading order — 1, 3, 5, 7 — because that is the
 *    order the finished stack reads in, for face-up and face-down trays
 *    alike. Pass one is *derived*: the tray's stacking and the turn
 *    together map pass-one feed positions onto pass-two feed positions, so
 *    pass one prints each sheet's own back in the order those positions
 *    land. On the default settings (face-down output, long-edge, stack
 *    slid back in as it lies) that derivation produces exactly the
 *    documented order: backs 8, 6, 4, 2 first, fronts 1, 3, 5, 7 after the
 *    reload.
 *  - Getting the derivation wrong pairs page 1 with page 8 — which is what
 *    reversing a whole document gets wrong. Each pass here is its own
 *    alternating group, derived from the other, never reversed wholesale.
 *  - Binding constrains the turn: long-edge keeps the same edge feeding
 *    first (the page turns like a book), short-edge needs the opposite edge
 *    feeding (the page turns like a notepad). Styles that violate that are
 *    refused rather than silently mis-printed.
 *  - Printers vary — trays stack both ways, feeds take paper from either
 *    end, the marked side faces up or down — so the reload style and a
 *    reverse-pass-two switch cover the alternatives, and the calibration
 *    sheet settles it on paper before a real document is committed.
 */

export type Binding = 'long' | 'short';

/** How pages land in the output tray: printed side visible, or facing down. */
export type OutputFace = 'face-up' | 'face-down';

/**
 * What the person does with the stack between the passes.
 *
 *  - `as-is`      — slide the stack back in exactly as it lies. Keeps the
 *                   stack order; long-edge only.
 *  - `spin`       — rotate 180° flat. Keeps the stack order, flips which
 *                   edge leads; short-edge only.
 *  - `over-long`  — turn the stack over left-to-right (like a page).
 *                   Reverses the stack order, keeps the leading edge;
 *                   long-edge only.
 *  - `over-short` — flip the stack end-over-end. Reverses the stack order,
 *                   flips the leading edge; short-edge only.
 */
export type ReloadStyle = 'as-is' | 'spin' | 'over-long' | 'over-short';

export type DuplexOptions = {
  binding: Binding;
  output: OutputFace;
  /** Defaults from binding + output; override for a printer that differs. */
  reload?: ReloadStyle;
  /**
   * Reverse pass two (pass one follows, so pairing survives). For a tray
   * that stacks the other way than the model expects — the calibration
   * sheet reveals it.
   */
  reverseFronts?: boolean;
  copies?: number;
  /** true: each copy's sheets stay together. false: stacks of identical sheets. */
  collate?: boolean;
};

export type ReloadInstructions = {
  style: ReloadStyle;
  /** Short heading, e.g. "Slide the stack back in as it lies". */
  title: string;
  /** Ordered steps, worded for a person standing at the printer. */
  steps: string[];
};

/** A page number, or null for a blank sheet (odd last page, unselected partner). */
export type PassPage = number | null;

export type DuplexPlan = {
  sheetsPerCopy: number;
  /** Backs in feed order; null prints an empty sheet. */
  pass1: PassPage[];
  /** Fronts in feed order; null prints an empty sheet. */
  pass2: PassPage[];
  firstPass: 'backs';
  /** One-line summaries for the screen: "Back sides — 8, 6, 4, 2". */
  pass1Label: string;
  pass2Label: string;
  reload: ReloadInstructions;
};

/** The default reload style for a binding + output combination. */
export function defaultReload(binding: Binding, output: OutputFace): ReloadStyle {
  // Face-down trays hold the inked side down with the blank side up after
  // pass one — the stack takes the fronts as it lies (long) or spun a half
  // turn (short). Face-up trays hold the inked side up, so the stack must be
  // turned over (long) or flipped end-over-end (short). Both defaults feed
  // the fronts in reading order with the backs derived — which is the
  // documented 8,6,4,2 → 1,3,5,7 order on an eight page document.
  if (output === 'face-down') return binding === 'long' ? 'as-is' : 'spin';
  return binding === 'long' ? 'over-long' : 'over-short';
}

/** Which reload styles make sense for a binding (the leading-edge rule). */
export function reloadStylesFor(binding: Binding): ReloadStyle[] {
  return binding === 'long' ? ['as-is', 'over-long'] : ['spin', 'over-short'];
}

/** Does this style reverse the stack order? */
export function reversesOrder(style: ReloadStyle): boolean {
  return style === 'over-long' || style === 'over-short';
}

/**
 * The pages the test sheet prints: the document's first sheet, front then
 * back. A one-page document has no back of its own, so page 0 (the blank
 * sheet the planner uses for a missing mate) stands in — the sheet still
 * feeds, and the printed side shows the orientation.
 */
export function testSheetPages(pageCount: number): number[] {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error('The test sheet needs a document with at least one page.');
  }
  return pageCount >= 2 ? [1, 2] : [1, 0];
}

/**
 * Plan a manual double-sided run over `pages` — the document as selected, in
 * ascending order. Pairing follows the original page numbers (page 2k backs
 * page 2k−1), so a range like 5–12 or a sparse selection still lands on the
 * right physical sheets.
 */
export function planManualDuplex(pages: number[], options: DuplexOptions): DuplexPlan {
  const { binding, output, reverseFronts = false, copies = 1, collate = true } = options;
  const style = options.reload ?? defaultReload(binding, output);

  if (pages.length === 0) {
    throw new Error('Manual Double Print needs at least one page.');
  }
  if (copies < 1) {
    throw new Error('Copies must be at least 1.');
  }
  if (!reloadStylesFor(binding).includes(style)) {
    throw new Error(
      binding === 'long'
        ? 'Long-edge binding keeps the same edge feeding first — use "slide back in" or "turn over".'
        : 'Short-edge binding needs the opposite edge feeding — use "spin around" or "flip end-over-end".',
    );
  }

  const selected = new Set(pages);

  // The physical sheets, in reading order. A sheet exists if either of its
  // two pages was selected.
  const sheetNumbers = [...new Set(pages.map((page) => Math.ceil(page / 2)))].sort((a, b) => a - b);
  const sheets = sheetNumbers.map((sheet) => {
    const front = selected.has(sheet * 2 - 1) ? sheet * 2 - 1 : null;
    const back = selected.has(sheet * 2) ? sheet * 2 : null;
    return { front, back };
  });

  if (sheets.every((sheet) => sheet.front === null)) {
    throw new Error(
      'This selection is only back sides of sheets. Include the page in front of them, or print single-sided.',
    );
  }

  // Pass two feeds in reading order — unless the tray stacks the other way.
  const order2 = sheets.map((_, index) => index);
  if (reverseFronts) order2.reverse();

  // The turn maps pass-one positions onto pass-two positions; the tray's
  // stacking then maps those back onto feed order. Both are their own
  // inverse, so pass-one feed order = stack(turn(order2)).
  const turn = <T>(seq: T[]): T[] => (reversesOrder(style) ? seq.slice().reverse() : seq);
  const stack = <T>(seq: T[]): T[] => (output === 'face-down' ? seq.slice().reverse() : seq);
  const order1 = stack(turn(order2));

  const onePass1: PassPage[] = order1.map((index) => sheets[index].back);
  const onePass2: PassPage[] = order2.map((index) => sheets[index].front);

  let pass1: PassPage[];
  let pass2: PassPage[];
  if (copies === 1 || collate) {
    const repeat = <T>(one: T[]) => {
      const out: T[] = [];
      for (let c = 0; c < copies; c += 1) out.push(...one);
      return out;
    };
    pass1 = repeat(onePass1);
    pass2 = repeat(onePass2);
  } else {
    // Uncollated: every copy of the first sheet's back, then every copy of
    // the second — stacks of identical sheets rather than sets.
    pass1 = [];
    for (const page of onePass1) {
      for (let c = 0; c < copies; c += 1) pass1.push(page);
    }
    pass2 = [];
    for (const page of onePass2) {
      for (let c = 0; c < copies; c += 1) pass2.push(page);
    }
  }

  const realBacks = onePass1.filter((p): p is number => p !== null);
  const realFronts = onePass2.filter((p): p is number => p !== null);
  const suffix = copies > 1 ? `, ×${copies}` : '';

  return {
    sheetsPerCopy: sheets.length,
    pass1,
    pass2,
    firstPass: 'backs',
    pass1Label: `Back sides — ${formatList(realBacks)}${realBacks.length < onePass1.length ? ' + blank' : ''}${suffix}`,
    pass2Label: `Front sides — ${formatList(realFronts)}${realFronts.length < onePass2.length ? ' + blank' : ''}${suffix}`,
    reload: reloadInstructions(style, output),
  };
}

/** "1, 3, 5, 7" — short enough to read standing up. */
export function formatList(pages: number[]): string {
  if (pages.length <= 8) return pages.join(', ');
  return `${pages.slice(0, 6).join(', ')} … ${pages[pages.length - 1]} (${pages.length} pages)`;
}

/**
 * What to do with the stack between the passes — the exact hand motions.
 * These words are the feature: a person follows them standing at the printer,
 * so each step is one thing they can check, and the printed-side orientation
 * is stated every time. Which side the printer actually marks is exactly what
 * the calibration sheet tests; the reload style is the switch when it differs.
 */
export function reloadInstructions(style: ReloadStyle, output: OutputFace): ReloadInstructions {
  const collect = 'Collect the printed sheets as one stack — do not reorder, fan, or drop them.';

  if (style === 'as-is') {
    return {
      style,
      title: 'Slide the stack back in as it lies',
      steps: [
        collect,
        output === 'face-down'
          ? 'Printed side is facing down and the blank side up. Leave the stack exactly that way.'
          : 'Printed side is facing up. Leave the stack exactly that way.',
        'Keeping that orientation, slide the whole stack back into the same tray, top edge first.',
      ],
    };
  }

  if (style === 'spin') {
    return {
      style,
      title: 'Spin the stack half a turn',
      steps: [
        collect,
        output === 'face-down'
          ? 'Keep the printed side facing down and rotate the whole stack 180° flat — the edge that was farthest from you is now nearest.'
          : 'Keep the printed side facing up and rotate the whole stack 180° flat — the edge that was farthest from you is now nearest.',
        'Slide the stack into the same tray, the edge now nearest you first.',
        'Short-edge binding is what calendars use: pages turn upward, not sideways.',
      ],
    };
  }

  if (style === 'over-long') {
    return {
      style,
      title: 'Turn the stack over like a book page',
      steps: [
        collect,
        'Turn the whole stack over left-to-right — the right edge swings up and over to the left, like closing a book.',
        output === 'face-down'
          ? 'The printed side now faces up, the top edge is still the top edge.'
          : 'The printed side now faces down, the top edge is still the top edge.',
        output === 'face-down'
          ? 'Slide the stack into the same tray, top edge first, printed side up.'
          : 'Slide the stack into the same tray, top edge first, printed side down.',
      ],
    };
  }

  return {
    style,
    title: 'Flip the stack end-over-end',
    steps: [
      collect,
      'Flip the whole stack end-over-end — the top edge swings down and away from you, like turning a calendar page upward.',
      output === 'face-down'
        ? 'The printed side now faces up and the edge that was at the bottom is at the top.'
        : 'The printed side now faces down and the edge that was at the bottom is at the top.',
      output === 'face-down'
        ? 'Slide the stack into the same tray, that top edge first, printed side up.'
        : 'Slide the stack into the same tray, that top edge first, printed side down.',
    ],
  };
}

/**
 * The one-sheet test document, as page content the engine renders.
 *
 * Two pages: a big number and an arrow marking the top edge, so one printed
 * sheet answers both questions a person has — which side prints, and which way
 * is up — before any real document is committed to paper.
 */
export const CALIBRATION_PAGES = [
  { number: 1, label: 'Front' },
  { number: 2, label: 'Back' },
] as const;
