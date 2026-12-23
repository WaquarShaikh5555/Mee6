# Wireless printing

Print photos, documents, and shares from the phone to a printer on the Wi-Fi
network — or by handing the job to Android's own print service. Two submission
paths, one rule: **the app reports what printers say, never what it hopes.**

> **Needs the installed app.** This feature ships in the Android build only.
> The development preview cannot reach printers; the Print screen says so
> instead of pretending.

## Two ways a job gets printed

```
choose source ──► pick printer ──► options ──► submit
                                          │
              ┌───────────────────────────┴───────────────────────────┐
              ▼                                                       ▼
   direct IPP (raw socket)                                Android print service
   the printer's own queue                                the system dialog
   progress watched by the app                            copies/collate owned
   cancel = Cancel-Job                                    by the system, states
                                                          mapped from PrintJobInfo
```

**Direct IPP** runs when the printer answers a capabilities query with
`PRINT-Job` in `operations-supported` **and** `application/pdf` among its
formats. Everything is raw sockets — `java.net.Socket` or `SSLSocket` on
port 631 — because `usesCleartextTraffic` can never be enabled in this app.
The wire format is implemented against the CUPS reference encoder and locked
by a byte-comparison suite (see the proofs below).

**The Android print service** is the fallback and the honest default for
printers that only speak IPP behind the OS: the same PDF goes through
`PrintManager.print` with media/duplex/color/resolution attributes. Copies and
collation are the *system dialog's* job in this path — `PrintAttributes` has no
copies setter, and fighting that would mean fighting the OS.

Submission order for **Auto**: probe caps → direct IPP when the printer truly
supports IPP PDF → otherwise the system dialog, with the reason shown in the
result card.

## Sources

| Source | What happens |
| --- | --- |
| Shared files (`SEND` / `SEND_MULTIPLE`) | Our own receiver, not expo-sharing: EXTRA_STREAM + ClipData, deduped, 64 KB chunks, 512 MB guard, queue survives app restarts. |
| Text shares | Printed straight from the string (one page per ~46 lines at 150 dpi). |
| Photos | Multi-select from the gallery, rendered onto real paper sizes (PWG keywords, `paperPoints()`), grid N-up, fit/fill/centre, mono, borderless margins. |
| Documents | DOCX/XLSX/PPTX parsed with `XmlPullParser` (our own zip reader — no Apache POI), rendered to A4 pages. Legacy `.doc/.xls/.ppt` fail honestly: re-save as the modern format. |

Receiving lives in `ShareReceiver.kt` (intent → cache + queue) and the intent
filters live in `app.json` (`SEND`, `SEND_MULTIPLE`). A cold-start share is
read when the Print screen asks for the queue — the intent is stamped
consumed so the same share never queues twice.

## Options and the capability gate

Every option shows only what the printer declared — inferred options are how
apps end up in silent-unsupported-parameter failures:

- `sides`, `media`, `media-type`, colour mode, quality, orientation, scaling,
  number-up: shown only when the caps response carries a real **choice list**
  (a list with one entry is a constant, not a choice).
- Tray and media-type rows appear only when `media-col-database` declared them.
- `copies` is offered only against the printer's `copies-supported` range;
  in the system-dialog path copies belong to the system dialog.
- The result card separates **"accepted"** from **"finished"**: the app says
  "the printer accepted the job, not that it has printed yet", and later
  states come from the printer's own `job-state` (`paused` never becomes
  `failed` — a paused job gets "Resume the print queue on the printer", with
  `job-state-reasons` quoted verbatim).

IPP submission streams the PDF with `Content-Length = head + file` in 64 KB
chunks; `Create-Job` + `Send-Document` when the printer advertises both,
`Print-Job` otherwise; `0x40F/0x413` (unsupported-attribute) → one retry with
a minimal attribute set. The job is watched (2 s polling, 5-minute cap) and
can be canceled with `Cancel-Job` (treats `0x0406 job-not-found` as already
done).

## Wi-Fi discovery (and what we deliberately do not do)

- `NsdManager.discoverServices("_ipp._tcp" / "_ipps._tcp")` — TXT records are
  a hint only; **truth comes from the IPP query** (`printer-make-and-model`,
  `printer-state`, …).
- `NEARBY_WIFI_DEVICES` is requested at runtime before scanning on API 33+.
- **No location permission is ever requested** (nothing here needs it).
- **No `WifiP2pManager`**: on pre-33 devices Wi-Fi Direct discovery requires
  location; on 33+ it would still mean peer discovery UI we do not ship. When
  a printer says "join my Wi-Fi Direct network", the person joins the
  printer's own AP in system Wi-Fi settings — the app explains exactly that
  and waits.
- Manual add accepts `ipp(s)://host[:port][/path]` (defaults 631 +
  `/ipp/print`) and refuses hosts that do not answer a connection.

## Manual Double Print (single-sided printers)

`src/print/duplex.ts` plans the two passes from a **physical simulation**
(reload style × binding × output face → stack order → which side ends up on
top), not from a remembered rule. The planner is locked by 20 property tests
(`__tests__/printDuplex.test.ts`): pass one prints backs in alternating order,
pass two prints fronts so each sheet pairs by original page number, the
odd-page blank sheet feeds in position, and a two-page calibration sheet
exposes a wrong-sided or upside reload.

The wizard (`print/manual-duplex.tsx`):

1. asks binding + how pages land in the tray + the reload style (default from
   the model, overridable — the switch for a printer that differs);
2. shows the plan (page lists for both passes, step-by-step reload words);
3. optionally prints a **test sheet** (the document's first sheet) so
   orientation and pairing are checked before real pages are spent;
4. submits pass one as a **single-sided** ordered subset (blank sheets
   included so every position feeds), then holds the reload instructions on
   screen until the person confirms;
5. submits pass two. Multi-copy plans already interleave copies sheet-by-sheet.

## Job log

`print/jobs.tsx` lists both origins: IPP jobs this app watches (cancel +
unwatch) and system jobs (states only — the OS exposes no progress). "Queued"
means *accepted*; "Printer: done" is the printer's `job-state = completed`.
The app never writes the word "printed" for a state it did not hear from the
printer.

## Proofs

- `npm run verify` — TypeScript + **368 jest tests**, including
  `printDuplex.test.ts` (20/20) and `print.test.tsx` (9/9).
- `/tmp/ipp-proof/proof.py` — **31/31**: byte-for-byte IPP message comparison
  against the CUPS encoder (203/203 bytes on the corpus), both 1setOf value
  shapes, nested collections, a Print-Job round-trip, malformed input.
- `/tmp/ipp-proof/client_test.py` — **19/19** over the real `IppClient` via
  jpype: round-trip, 4xx-with-IPP-body, non-IPP response → "not a printing
  response", refused connection → "Nothing is listening…", URI parsing ×6,
  TLS detection.

## Where the code lives

| Path | Role |
| --- | --- |
| `modules/print/` | Expo module: discovery, caps, submit, watch, cancel, share intake (`expo.modules.printarena`) |
| `src/print/engine.ts` | Typed TS bridge + `PrintError` mapping |
| `src/print/catalog.ts` | PWG media keywords, option lists, capability gate, range parsing |
| `src/print/duplex.ts` | Manual-duplex planner (pure, proven) |
| `src/app/(app)/print/` | Entry, options, manual-duplex wizard, jobs |

Wire-format reference: the CUPS `ipp.c` encoder/decoder, kept in the proof
suite. Opcodes/statuses are from PWG stdopcodes; the encoder sends
continuation values as `value-tag + zero length name` (both legal shapes are
decoded).
