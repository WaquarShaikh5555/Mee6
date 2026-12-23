/**
 * Print options, as data.
 *
 * The options screen renders from here and the engine receives the values;
 * each entry names the capability list that gates it, so an option the
 * printer never declared simply does not appear. Nothing in this file is a
 * claim about any printer — only about the vocabulary the app speaks.
 */

import type { PrinterCaps } from './engine';

export type OptionChoice = { value: string; label: string };

/** PWG media keywords we can name; the printer's own list wins when present. */
export const PAPER_CHOICES: OptionChoice[] = [
  { value: 'iso_a4_210x297mm', label: 'A4' },
  { value: 'iso_a5_148x210mm', label: 'A5' },
  { value: 'iso_a3_297x420mm', label: 'A3' },
  { value: 'na_letter_8.5x11in', label: 'Letter' },
  { value: 'na_legal_8.5x14in', label: 'Legal' },
  { value: 'na_4x6in', label: 'Photo 4×6' },
  { value: 'iso_a6_105x148mm', label: 'A6' },
];

export const QUALITY_CHOICES: { value: number; label: string }[] = [
  { value: 3, label: 'Draft' },
  { value: 4, label: 'Normal' },
  { value: 5, label: 'High' },
];

export const ORIENTATION_CHOICES: { value: number; label: string }[] = [
  { value: 3, label: 'Portrait' },
  { value: 4, label: 'Landscape' },
];

export const SCALING_CHOICES: OptionChoice[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'fit', label: 'Fit to page' },
  { value: 'fill', label: 'Fill page' },
  { value: 'none', label: 'Actual size' },
];

export const NUMBER_UP_CHOICES: { value: number; label: string }[] = [
  { value: 1, label: '1 per sheet' },
  { value: 2, label: '2 per sheet' },
  { value: 4, label: '4 per sheet' },
  { value: 6, label: '6 per sheet' },
  { value: 8, label: '8 per sheet' },
];

export const PHOTO_PLACEMENT_CHOICES: OptionChoice[] = [
  { value: 'fit', label: 'Fit (no crop)' },
  { value: 'fill', label: 'Fill (crop)' },
  { value: 'center', label: 'Actual size' },
];

export const SIDES_CHOICES: OptionChoice[] = [
  { value: 'one-sided', label: 'Single-sided' },
  { value: 'two-sided-long-edge', label: 'Duplex · long-edge' },
  { value: 'two-sided-short-edge', label: 'Duplex · short-edge' },
];

export const COLOR_CHOICES: OptionChoice[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'color', label: 'Colour' },
  { value: 'monochrome', label: 'Black & white' },
];

/**
 * Which capability list gates each option. `null` means the option is
 * always available (copies, job name — standards every IPP printer takes).
 */
export const CAP_GATE = {
  media: 'media',
  sides: 'sides',
  colorMode: 'colorModes',
  quality: 'qualities',
  orientation: 'orientations',
  scaling: 'scalings',
  numberUp: 'numberUp',
  tray: 'trays',
  mediaType: 'mediaTypes',
} as const;

/** True when the printer declared the option at all. */
export function isOptionAvailable(caps: PrinterCaps | null, key: keyof typeof CAP_GATE): boolean {
  if (!caps) return false;
  switch (CAP_GATE[key]) {
    case 'media':
      return caps.media.length > 0;
    case 'sides':
      return caps.sides.length > 0;
    case 'colorModes':
      return caps.colorModes.length > 1;
    case 'qualities':
      return caps.qualities.length > 1;
    case 'orientations':
      return caps.orientations.length > 1;
    case 'scalings':
      return caps.scalings.length > 1;
    case 'numberUp':
      return caps.numberUp.some((n) => n > 1);
    case 'trays':
      return caps.trays.length > 1;
    case 'mediaTypes':
      return caps.mediaTypes.length > 1;
    default:
      return false;
  }
}

/** Filter a static choice list down to what the printer supports. */
export function choicesFor<T extends { value: string | number }>(
  choices: T[],
  supported: (string | number)[],
): T[] {
  if (supported.length === 0) return [];
  return choices.filter((choice) => supported.includes(choice.value));
}

/** Paper points for the photo renderer, from the chosen media keyword. */
export const MEDIA_POINTS: Record<string, [number, number]> = {
  iso_a3_297x420mm: [841, 1191],
  iso_a4_210x297mm: [595, 842],
  iso_a5_148x210mm: [419, 595],
  iso_a6_105x148mm: [297, 419],
  'na_letter_8.5x11in': [612, 792],
  'na_legal_8.5x14in': [612, 1008],
  na_4x6in: [432, 288],
};

/** A human label for a media keyword, falling back to the keyword itself. */
export function mediaLabel(media: string): string {
  return PAPER_CHOICES.find((choice) => choice.value === media)?.label ?? media;
}

/** `1-4,7` style summary for a set of page numbers, ascending. */
export function formatPageSet(pages: number[]): string {
  if (pages.length === 0) return '';
  const sorted = [...pages].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0]!;
  let previous = start;
  for (let i = 1; i <= sorted.length; i += 1) {
    const current = sorted[i];
    if (current !== undefined && current === previous + 1) {
      previous = current;
      continue;
    }
    parts.push(start === previous ? `${start}` : `${start}-${previous}`);
    if (current !== undefined) {
      start = current;
      previous = current;
    }
  }
  return parts.join(',');
}

/** Parse `1-4,7` into page numbers; throws with words on nonsense. */
export function parsePageRange(input: string, maxPages: number): number[] {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'all') {
    return Array.from({ length: maxPages }, (_, i) => i + 1);
  }
  const pages: number[] = [];
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim();
    if (part === '') continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from < 1 || to > maxPages || from > to) {
        throw new Error(
          from > to
            ? `Page range ${part} runs backwards.`
            : `Page range ${part} is outside the document (it has ${maxPages} pages).`,
        );
      }
      for (let page = from; page <= to; page += 1) pages.push(page);
      continue;
    }
    const single = Number(part);
    if (!Number.isInteger(single) || single < 1 || single > maxPages) {
      throw new Error(`“${part}” is not a page between 1 and ${maxPages}.`);
    }
    pages.push(single);
  }
  if (pages.length === 0) throw new Error('That page range selects no pages.');
  return pages;
}
