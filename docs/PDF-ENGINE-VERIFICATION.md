# Verification of the PDF engine fix

This is the evidence behind the 0.15.1 PDF work, written down so the next change
to `modules/pdf` has something to stand on. Nothing here ships; it is a record of
what was actually run, on what, and what it showed.

## The bug

`PDDocument.importPage` copies a page's drawings but leaves `/Resources`
pointing at the document the page came from. Its own source warns about it:

> inherited resources of source document are not imported to destination page

Resources are where a page keeps its fonts, pictures and form objects. A page
without them has a shape but draws nothing — and the source document is closed
as soon as the next file in the merge queue is opened.

That was "merge does not work", and split, delete and rearrange had inherited
the same fault because they all used the same one-line copy.

## Reproduced, then fixed, against real PDFBox

A desktop JVM was given the real Apache PDFBox 2.0.20 jar (the same library, same
`importPage` code, same `PDCloneUtility`) and three documents: two carrying their
own resources, one inheriting them from its page tree — the usual shape of a file
written by a design tool.

| | pages | pages naming a font | save |
|---|---|---|---|
| old path (`importPage` only) | 3 | **2** | **throws `COSStream has been closed and cannot be read. Perhaps its enclosing PDDocument has been closed?`** once the source is closed first |
| new path (`PdfPages.copy`) | 3 | **3** | saves; all three pages keep their text |

The exception is the one that matters. The app opens a source, copies pages,
closes it, and saves the result at the end — exactly the order that throws. On a
phone that arrives as the tool failing with an unhelpful message, or a file that
opens blank.

## All 21 tools, against the same library

Each tool's Kotlin was mirrored in Python on the same jar and run end to end.
21 of 21 produced a file that opens and holds what it should: page counts, text,
rotation, encryption, metadata, images, ZIP entries and the signed page were all
read back and checked.

That harness cannot prove Kotlin compiles or that Android behaves. It proves the
algorithms and the page arithmetic are right.

## At the limits

Beyond the three sample documents, the copier and the rest of the engine were
run at the edges, on the same library:

- 150 pages + 150 pages → 300, every page resolving a font. The same 150-page
  file merged ten times → 1500 pages, all drawable.
- A cropped page keeps its full sheet (A4 stays A4, the crop stays the crop) and
  its rotation; an unusual 200×300 sheet survives as itself.
- Text that is not plain ASCII — accents, the rupee sign — survives the copy.
- Six truncations of one file (at 10–99%): each one either merged to a document
  that opens, or was refused. None produced a half-written result.
- 120 pages split into 120 files, into 12 chunks of 10, deleted down to one,
  reversed, rotated four times, protected with AES-256, unlocked, zipped, and
  read back: page counts, order, text and encryption all held.
- A wrong password is refused rather than silently tried; an empty file is
  reported as empty rather than saved as a success.

Two assertions failed on the way there and both were the test's own arithmetic
(an A4 page at 3× is 1785×2525, and a reversed document's first line is its
last page). The one real defect found in review was the copier setting the
sheet from the crop box; it is fixed and covered by its own run.

## Compiling the Kotlin

The module itself was compiled with kotlinc 2.4.21 against PDFBox 2.0.20's real
signatures, with small hand-written stubs for `android.*` and `expo.modules.*`
(whose names and shapes are not what was in question):

- `PdfPages.kt`, `PdfOpen.kt`, `PdfEdit.kt`, `PdfConvert.kt`, `PdfOptimise.kt`,
  `PdfSecure.kt`, `PdfSignatures.kt`, `PdfFiles.kt`, `PdfEngine.kt` — all clean.
- The compiled `PdfPages` class was then run against the three documents and
  produced 7 pages, 7 drawable, text in the order of the files.

`PdfArenaModule.kt` was not compiled (it needs the Expo modules core, which is
not available outside an Android build); it only gained one line setting
`PdfOpen.scratchDir`. CI compiles it on every push.

## What this changes for the future

- Every page copy goes through `PdfPages.copy`. A test fails the build if
  `importPage` is called anywhere else in the module.
- Documents are opened with a scratch directory, so a large scan spills to disk
  instead of the heap.
- A picker copy that the system cleared is explained ("choose it again"), not
  reported as a broken document.
