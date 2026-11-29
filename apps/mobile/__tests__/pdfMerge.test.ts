/**
 * The page copier, and the tools that depend on it.
 *
 * This is the regression guard for the bug that shipped as "merge does not
 * work": pages copied with the library's `importPage` alone keep pointing at
 * the document they came from, which is closed as soon as the next file is
 * opened. The saved file then has pages that draw nothing, or a merge that
 * throws "COSStream has been closed" when it is saved.
 *
 * Both behaviours were reproduced outside the app against real PDFBox before
 * this file was written, so what is asserted here is the shape of the fix:
 * every page-copying tool goes through one copier, and that copier does the
 * four things the library does not.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { PDF_TOOLS } from '@/pdf/catalog';

const KOTLIN = join(__dirname, '..', 'modules/pdf/android/src/main/java/expo/modules/pdfarena');

function source(name: string): string {
  return readFileSync(join(KOTLIN, name), 'utf8');
}

const pages = source('PdfPages.kt');
const edit = source('PdfEdit.kt');
const convert = source('PdfConvert.kt');

/** Every `.kt` file in the module, so a new tool cannot slip past this. */
const everyFile = readdirSync(KOTLIN).filter((name) => name.endsWith('.kt'));

describe('pages are copied the whole way', () => {
  it('carries resources, including the ones a page only inherits', () => {
    expect(pages).toContain('fun copy(');
    expect(pages).toContain('COSName.RESOURCES');
    expect(pages).toContain('removeItem(COSName.RESOURCES)');
    // The inherited case is the one that broke: the page tree holds the
    // dictionary, not the page.
    expect(pages).toContain('fun inheritedResources(');
    expect(pages).toContain('getDictionaryObject(COSName.PARENT)');
  });

  it('clones through one cache per document', () => {
    // PDFCloneUtility's cache is what stops a font used on forty pages from
    // being copied forty times.
    expect(pages).toContain('class Cloner(');
    expect(pages).toContain('PDFCloneUtility');
  });

  it('keeps the page box and the turn', () => {
    expect(pages).toContain('page.mediaBox');
    expect(pages).toContain('page.cropBox');
    expect(pages).toContain('page.rotation');
  });

  it('keeps the sheet and the crop apart, not one from the other', () => {
    // A page cropped for viewing still has its full sheet; printing needs it.
    expect(pages).toContain('boxOf(original.mediaBox)');
    expect(pages).toContain('boxOf(original.cropBox)');
  });

  it('leaves the source page tree behind', () => {
    // Cloning /Parent drags the source's whole tree into the result.
    expect(pages).toContain('dictionary.removeItem(COSName.PARENT)');
    expect(pages).toContain('removeItem(COSName.STRUCT_PARENTS)');
  });

  it('writes a big result to a scratch file, not to the heap', () => {
    // Mixed: a normal merge stays in memory, a big one spills instead of dying.
    expect(pages).toContain('setupMixed');
    expect(pages).toContain('setTempDir');
  });
});

describe('every tool that copies a page goes through the copier', () => {
  it('never calls importPage outside PdfPages', () => {
    const offenders = everyFile
      .filter((name) => name !== 'PdfPages.kt')
      .filter((name) => source(name).includes('.importPage('));

    expect(offenders).toEqual([]);
  });

  it('uses PdfPages.copy for merge, split, delete and rearrange', () => {
    const calls = (edit.match(/PdfPages\.copy\(/g) ?? []).length;

    // merge, split-to-one, split-to-many, delete, rearrange
    expect(calls).toBeGreaterThanOrEqual(5);
    expect(convert).toContain('PdfPages.copy(');
  });

  it('gives each run of the copier one cloner per destination', () => {
    expect(edit).toContain('PdfPages.Cloner(target)');
    expect(convert).toContain('PdfPages.Cloner(single)');
  });
});

describe('merge survives the files it will really meet', () => {
  it('keeps going when one file cannot be read, and says which', () => {
    expect(edit).toContain('unreadable.add(');
    expect(edit).toContain('target.pages.remove(');
  });

  it('names a locked file as locked rather than as damaged', () => {
    expect(edit).toContain('PdfOpen.PdfFailure.Kind.PASSWORD');
    expect(edit).toContain('needs its own password');
  });

  it('refuses to hand back an empty merge', () => {
    expect(edit).toContain('None of those files could be read.');
  });
});

describe('a page that the system cleared is explained, not swallowed', () => {
  const files = source('PdfFiles.kt');

  it('recognises a picker copy that no longer exists', () => {
    expect(files).toContain('/cache/');
    expect(files).toContain('recoverFromCache');
  });

  it('tells the person to choose it again', () => {
    expect(files).toContain('Choose it again');
  });
});

describe('the catalogue still agrees with the engine', () => {
  it('has a copier for every tool whose input is pages', () => {
    const pageTools = PDF_TOOLS.filter(
      (tool) => tool.input === 'pdf' || tool.input === 'pdfs',
    ).map((tool) => tool.id);

    // Every one of them is either dispatched in the engine or reads the file
    // without writing a new page set (compare, which reports figures only).
    const engine = source('PdfEngine.kt');
    const missing = pageTools.filter(
      (id) => id !== 'compare' && !engine.includes(`"${id}" ->`),
    );

    expect(missing).toEqual([]);
  });
});
