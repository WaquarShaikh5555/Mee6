/**
 * Manual Double Print — the physical proof.
 *
 * The planner is arithmetic; this file is the physics. `simulate` takes a
 * finished plan and plays it out on real sheets: which physical sheet feeds
 * when, what the tray stacks, how the turn lands, what the person finally
 * reads. It is deliberately independent of the planner's internals — it only
 * sees `pass1`, `pass2` and the reload style — so a planner bug shows up as a
 * mispaired or misordered sheet here.
 *
 * The model matches `src/print/duplex.ts`: the tray stacks first-out at the
 * bottom for face-down output (last sheet on top) and first-out on top for
 * face-up; the person feeds from the top of the pile; the machine prints
 * each page's top toward the feeding edge (the binding rule — long-edge
 * keeps that edge, short-edge flips it — is asserted structurally by
 * `reloadStylesFor` and re-checked here per style).
 */

import {
  CALIBRATION_PAGES,
  defaultReload,
  formatList,
  planManualDuplex,
  reloadStylesFor,
  type Binding,
  type DuplexPlan,
  type OutputFace,
  type PassPage,
  type ReloadStyle,
  testSheetPages,
} from '@/print/duplex';

type Sheet = { front: PassPage; back: PassPage };

/** Play a plan out on physical sheets and return what the person reads. */
function simulate(plan: DuplexPlan, output: OutputFace): Sheet[] {
  const count = plan.pass1.length;
  expect(plan.pass2.length).toBe(count); // both passes must feed the same paper

  // Physical sheet id = the order it feeds in pass one. Pass one inks the
  // side that will read as the back.
  const back: PassPage[] = plan.pass1.slice();
  const front: PassPage[] = new Array(count).fill(null);

  // After pass one the tray stacks the eject order (= feed order).
  const afterPass1 = range(count);
  const stacked = output === 'face-down' ? afterPass1.slice().reverse() : afterPass1;

  // The turn between passes.
  const turned =
    plan.reload.style === 'over-long' || plan.reload.style === 'over-short'
      ? stacked.slice().reverse()
      : stacked;

  // Pass two feeds from the top of the turned pile; each sheet takes its
  // front from the plan at its feed position.
  turned.forEach((physical, position) => {
    front[physical] = plan.pass2[position];
  });

  // The person reads the stack: a face-down tray is turned over once (pile
  // flips back to feed order), a face-up tray reads as it lies — both end at
  // the turned feed order under the standard stacking model.
  return turned.map((physical) => ({ front: front[physical], back: back[physical] }));
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

/** The sheets a reader must see, in order, for the pages selected. */
function expectedReading(pages: number[]): Sheet[] {
  const selected = new Set(pages);
  const sheetNumbers = [...new Set(pages.map((p) => Math.ceil(p / 2)))].sort((a, b) => a - b);
  return sheetNumbers.map((sheet) => ({
    front: selected.has(sheet * 2 - 1) ? sheet * 2 - 1 : null,
    back: selected.has(sheet * 2) ? sheet * 2 : null,
  }));
}

/** Every combination a person can actually produce in the UI. */
const BINDINGS: Binding[] = ['long', 'short'];
const OUTPUTS: OutputFace[] = ['face-up', 'face-down'];
const COUNTS = [1, 2, 3, 7, 8, 9, 10];
const CONTIGUOUS = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function stylesFor(binding: Binding): ReloadStyle[] {
  return reloadStylesFor(binding);
}

/** Every sheet must be a true pair of the original document (or blank). */
function paired(reading: Sheet[]): boolean {
  return reading.every(({ front, back }) => {
    if (front !== null && back !== null) return back === front + 1;
    return true;
  });
}

describe('manual double print — pairing and reading order', () => {
  it.each(BINDINGS.flatMap((binding) => OUTPUTS.map((output) => [binding, output] as const)))(
    'reads 1…N correctly with every reload style and reverse switch — %s edge, %s output',
    (binding, output) => {
      for (const count of COUNTS) {
        for (const style of stylesFor(binding)) {
          for (const reverseFronts of [false, true]) {
            const pages = CONTIGUOUS(count);
            const plan = planManualDuplex(pages, { binding, output, reload: style, reverseFronts });
            const reading = simulate(plan, output);
            const expected = expectedReading(pages);
            // Pairing must survive every switch. Reading order is the model's
            // — reversing pass two deliberately mirrors it for a tray that
            // stacks the other way.
            expect({ count, style, reverseFronts, paired: paired(reading) }).toEqual({
              count,
              style,
              reverseFronts,
              paired: true,
            });
            expect(reading).toEqual(reverseFronts ? expected.slice().reverse() : expected);
          }
        }
      }
    },
  );

  it('produces the documented order on the default settings: 8, 6, 4, 2 then 1, 3, 5, 7', () => {
    const plan = planManualDuplex([1, 2, 3, 4, 5, 6, 7, 8], {
      binding: 'long',
      output: 'face-down',
    });
    expect(plan.pass1).toEqual([8, 6, 4, 2]);
    expect(plan.pass2).toEqual([1, 3, 5, 7]);
    expect(plan.reload.style).toBe('as-is');
    expect(simulate(plan, 'face-down')).toEqual(expectedReading([1, 2, 3, 4, 5, 6, 7, 8]));
  });

  it('produces the same order on a face-up printer with the over-turn', () => {
    const plan = planManualDuplex([1, 2, 3, 4, 5, 6, 7, 8], {
      binding: 'long',
      output: 'face-up',
    });
    expect(plan.pass1).toEqual([8, 6, 4, 2]);
    expect(plan.pass2).toEqual([1, 3, 5, 7]);
    expect(plan.reload.style).toBe('over-long');
    expect(simulate(plan, 'face-up')).toEqual(expectedReading([1, 2, 3, 4, 5, 6, 7, 8]));
  });

  it('gives short-edge the opposite-edge turn and still reads correctly', () => {
    for (const output of OUTPUTS) {
      const plan = planManualDuplex([1, 2, 3, 4, 5, 6, 7, 8], { binding: 'short', output });
      expect(plan.reload.style).toBe(output === 'face-down' ? 'spin' : 'over-short');
      expect(plan.pass1).toEqual([8, 6, 4, 2]);
      expect(plan.pass2).toEqual([1, 3, 5, 7]);
      expect(simulate(plan, output)).toEqual(expectedReading([1, 2, 3, 4, 5, 6, 7, 8]));
    }
  });

  it('prints one blank back for an odd page count and still pairs every sheet', () => {
    const pages = [1, 2, 3, 4, 5, 6, 7];
    const plan = planManualDuplex(pages, { binding: 'long', output: 'face-down' });
    expect(plan.pass1.filter((p) => p === null)).toHaveLength(1);
    // The sheet whose back does not exist still feeds — first, because the
    // turn puts sheet four at the head of pass one.
    expect(plan.pass1).toEqual([null, 6, 4, 2]);
    expect(plan.pass2).toEqual([1, 3, 5, 7]);
    expect(simulate(plan, 'face-down')).toEqual(expectedReading(pages));
    expect(plan.pass1Label).toContain('blank');
  });

  it('keeps pairing on a sparse selection — only the sheets asked for', () => {
    const pages = [1, 2, 4, 7, 9, 10];
    for (const binding of BINDINGS) {
      for (const output of OUTPUTS) {
        const plan = planManualDuplex(pages, { binding, output });
        const reading = simulate(plan, output);
        expect(reading).toEqual(expectedReading(pages));
      }
    }
  });

  it('refuses a selection that is only back sides', () => {
    expect(() => planManualDuplex([2, 4, 6], { binding: 'long', output: 'face-down' })).toThrow(
      /back sides/,
    );
  });

  it('refuses a reload style that violates the binding', () => {
    expect(() =>
      planManualDuplex([1, 2], { binding: 'long', output: 'face-down', reload: 'spin' }),
    ).toThrow(/Long-edge/);
    expect(() =>
      planManualDuplex([1, 2], { binding: 'short', output: 'face-down', reload: 'as-is' }),
    ).toThrow(/Short-edge/);
  });

  it('refuses an empty selection and zero copies', () => {
    expect(() => planManualDuplex([], { binding: 'long', output: 'face-down' })).toThrow();
    expect(() => planManualDuplex([1, 2], { binding: 'long', output: 'face-down', copies: 0 })).toThrow(
      /Copies/,
    );
  });
});

describe('manual double print — copies and collation', () => {
  const pages = [1, 2, 3, 4];

  it('collated copies print as whole sets, each correctly paired', () => {
    const plan = planManualDuplex(pages, { binding: 'long', output: 'face-down', copies: 2 });
    expect(plan.pass1).toEqual([4, 2, 4, 2]);
    expect(plan.pass2).toEqual([1, 3, 1, 3]);
    // Reading: copy one's sheets, then copy two's.
    const reading = simulate(plan, 'face-down');
    expect(reading.map((s) => s.front)).toEqual([1, 3, 1, 3]);
    expect(reading.map((s) => s.back)).toEqual([2, 4, 2, 4]);
  });

  it('uncollated copies stack identical sheets together', () => {
    const plan = planManualDuplex(pages, {
      binding: 'long',
      output: 'face-down',
      copies: 2,
      collate: false,
    });
    expect(plan.pass1).toEqual([4, 4, 2, 2]);
    expect(plan.pass2).toEqual([1, 1, 3, 3]);
    const reading = simulate(plan, 'face-down');
    expect(reading.map((s) => s.front)).toEqual([1, 1, 3, 3]);
    expect(reading.map((s) => s.back)).toEqual([2, 2, 4, 4]);
  });

  it('keeps pairing for copies of an odd page count', () => {
    const odd = [1, 2, 3, 4, 5];
    const plan = planManualDuplex(odd, { binding: 'long', output: 'face-down', copies: 3 });
    const reading = simulate(plan, 'face-down');
    expect(reading.map((s) => s.front)).toEqual([1, 3, 5, 1, 3, 5, 1, 3, 5]);
    expect(reading.map((s) => s.back)).toEqual([2, 4, null, 2, 4, null, 2, 4, null]);
  });
});

describe('manual double print — defaults, labels and instructions', () => {
  it('picks a legal default reload for every binding and output', () => {
    for (const binding of BINDINGS) {
      for (const output of OUTPUTS) {
        const style = defaultReload(binding, output);
        expect(stylesFor(binding)).toContain(style);
        const plan = planManualDuplex([1, 2, 3, 4, 5, 6, 7, 8], { binding, output });
        expect(plan.reload.style).toBe(style);
        expect(simulate(plan, output)).toEqual(expectedReading([1, 2, 3, 4, 5, 6, 7, 8]));
      }
    }
  });

  it('states the printed-side orientation in every instruction step set', () => {
    for (const binding of BINDINGS) {
      for (const output of OUTPUTS) {
        const plan = planManualDuplex([1, 2], { binding, output });
        const text = plan.reload.steps.join(' ');
        expect(text).toMatch(/printed side/i);
        expect(plan.reload.steps.length).toBeGreaterThanOrEqual(3);
        expect(plan.reload.title.length).toBeGreaterThan(8);
      }
    }
  });

  it('lists exactly the pages each pass prints', () => {
    const plan = planManualDuplex([1, 2, 3, 4, 5, 6, 7, 8], {
      binding: 'long',
      output: 'face-down',
    });
    expect(plan.pass1Label).toBe('Back sides — 8, 6, 4, 2');
    expect(plan.pass2Label).toBe('Front sides — 1, 3, 5, 7');
    expect(plan.firstPass).toBe('backs');
  });

  it('formats long page lists compactly', () => {
    expect(formatList([1, 3, 5, 7])).toBe('1, 3, 5, 7');
    const long = Array.from({ length: 20 }, (_, i) => i * 2 + 1);
    const text = formatList(long);
    expect(text).toContain('…');
    expect(text).toContain('39');
    expect(text.length).toBeLessThan(40);
  });

  it('describes a two-page calibration sheet', () => {
    expect(CALIBRATION_PAGES).toHaveLength(2);
    expect(CALIBRATION_PAGES[0].number).toBe(1);
    expect(CALIBRATION_PAGES[1].label).toBe('Back');
  });
});

describe('test sheet pages', () => {
  it('prints the first sheet, front then back, for a multi-page document', () => {
    expect(testSheetPages(2)).toEqual([1, 2]);
    expect(testSheetPages(9)).toEqual([1, 2]);
  });

  it('stands a blank back in for a one-page document instead of asking for page 2', () => {
    expect(testSheetPages(1)).toEqual([1, 0]);
  });

  it('refuses a document with no pages', () => {
    expect(() => testSheetPages(0)).toThrow('at least one page');
    expect(() => testSheetPages(Number.NaN)).toThrow('at least one page');
  });
});
