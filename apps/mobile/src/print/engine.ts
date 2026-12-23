/**
 * The print engine, as the app sees it.
 *
 * Discovery, capabilities, jobs and incoming shares all live in Kotlin; this
 * file is the typed edge plus the honest error mapping. Nothing here pretends
 * a submission was a success — `SubmitResult.message` carries the native words
 * verbatim, and job states arrive later through `onJobState`.
 *
 * `requireOptionalNativeModule` keeps the same bundle running in the web
 * preview, where the feature says so instead of crashing.
 */

export type PrinterInfo = {
  name: string;
  uri: string;
  host: string;
  port: number;
  path: string;
  tls: boolean;
  source: 'network' | 'manual' | 'saved';
  makeModel: string | null;
};

export type TrayInfo = {
  source: string;
  label: string | null;
  mediaTypes: string[];
};

/**
 * What the printer said it can do. Every list is read from
 * Get-Printer-Attributes; an empty list means "not declared" and the matching
 * option stays hidden — capabilities are never inferred from the brand.
 */
export type PrinterCaps = {
  uri: string;
  makeModel: string | null;
  state: 'idle' | 'printing' | 'stopped' | null;
  stateReasons: string[];
  acceptingJobs: boolean | null;
  formats: string[];
  sides: string[];
  duplex: boolean;
  colorModes: string[];
  qualities: number[];
  media: string[];
  mediaDefault: string | null;
  trays: TrayInfo[];
  mediaTypes: string[];
  resolutions: [number, number][];
  orientations: number[];
  scalings: string[];
  numberUp: number[];
  copiesRange: [number, number] | null;
  operations: number[];
  borderlessMedia: string[];
  supportsIppPdf: boolean;
};

export type PrintOptions = {
  copies?: number;
  collate?: boolean;
  sides?: string;
  colorMode?: string;
  quality?: number;
  media?: string;
  tray?: string;
  mediaType?: string;
  orientation?: number;
  numberUp?: number;
  scaling?: string;
  resolutionX?: number;
  resolutionY?: number;
  jobName?: string;
};

export type PhotoOptions = {
  /** Paper keyword (PWG media name) — the renderer derives the size. */
  media?: string;
  perSheet?: number;
  placement?: 'fit' | 'fill' | 'center';
  border?: number;
  mono?: boolean;
  quality?: number;
};

/** What a print job will be made of — shared by the picker and the screens. */
export type PrintSources = {
  mode: 'pdf' | 'photo' | 'doc';
  paths: string[];
  mime?: string;
  name?: string;
  /** Plain-text shares: printed straight from the string. */
  text?: string;
};

export type SubmitRequest = {
  /** What the source IS: a PDF, photos to lay out, or a document to render. */
  mode: 'pdf' | 'photo' | 'doc';
  sourcePaths: string[];
  sourceMime?: string;
  sourceName?: string;
  /** A plain-text share, printed without ever being a file on disk elsewhere. */
  sourceText?: string;
  destination?: 'auto' | 'ipp' | 'system';
  ippUri?: string | null;
  /** `1-4,7` — applied before either path prints. */
  pageRange?: string | null;
  options?: PrintOptions;
  photo?: PhotoOptions;
  /** Keep watching the IPP job and emit `onJobState` until it settles. */
  watch?: boolean;
};

export type SubmitResult = {
  mode: 'ipp' | 'system';
  jobId: number | null;
  printer: string | null;
  message: string;
};

/** A share that came into the app, or a visible reason it could not. */
export type ShareEntry = {
  id: string;
  kind: 'file' | 'text' | 'error';
  path?: string | null;
  name?: string | null;
  mime?: string | null;
  size?: number | null;
  text?: string | null;
  reason?: 'unsupported' | 'unreadable' | 'too-large' | 'legacy' | null;
  message?: string | null;
};

export type JobEntry = {
  id: string;
  jobId?: number;
  uri?: string;
  printer?: string | null;
  name: string;
  state: 'queued' | 'printing' | 'paused' | 'finished' | 'failed' | 'canceled';
  message: string;
  updatedAt?: number;
  createdAt?: number;
  origin: 'ipp' | 'system';
};

export type JobStateEvent = {
  id: string;
  uri: string;
  jobId: number;
  printer: string | null;
  state: JobEntry['state'];
  message: string;
  sheets: number | null;
  reasons: string[];
  terminal: boolean;
};

type PrintArenaNative = {
  takeSharedFiles(): Promise<ShareEntry[]>;
  dismissSharedFiles(): Promise<void>;
  discoverPrinters(windowMs: number): Promise<PrinterInfo[]>;
  queryCapabilities(uri: string): Promise<PrinterCaps>;
  addManualPrinter(uri: string, name?: string | null): Promise<PrinterInfo & { caps: PrinterCaps }>;
  getSavedPrinters(): Promise<PrinterInfo[]>;
  removeSavedPrinter(uri: string): Promise<void>;
  setDefaultPrinter(uri: string | null): Promise<void>;
  getDefaultPrinter(): Promise<string | null>;
  submitPrint(request: SubmitRequest): Promise<SubmitResult>;
  startWatchingJob(uri: string, jobId: number): Promise<void>;
  stopWatchingJob(uri: string, jobId: number): Promise<void>;
  cancelJob(uri: string, jobId: number): Promise<void>;
  listSystemJobs(): Promise<JobEntry[]>;
  getJobLog(): Promise<JobEntry[]>;
  clearJobLog(): Promise<void>;
  addListener(event: 'onIncomingShare', listener: (payload: { count: number }) => void): {
    remove(): void;
  };
  addListener(event: 'onJobState', listener: (payload: JobStateEvent) => void): {
    remove(): void;
  };
};

function nativeModule(): PrintArenaNative | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-modules-core').requireOptionalNativeModule?.('PrintArena');
    return (mod as PrintArenaNative | null) ?? null;
  } catch {
    return null;
  }
}

/** False in the web preview and Expo Go; the UI explains rather than fails. */
export function isPrintAvailable(): boolean {
  return nativeModule() !== null;
}

function requireEngine(): PrintArenaNative {
  const engine = nativeModule();
  if (!engine) {
    throw new PrintError(
      'unavailable',
      'Wireless printing needs the installed app. The preview cannot reach printers from here.',
    );
  }
  return engine;
}

export type PrintErrorCode = 'unavailable' | 'unsupported' | 'unreachable' | 'range' | 'unknown';

export class PrintError extends Error {
  readonly code: PrintErrorCode;

  constructor(code: PrintErrorCode, message: string) {
    super(message);
    this.name = 'PrintError';
    this.code = code;
  }
}

/** Native rejections arrive as messages; classify the ones we can act on. */
function toPrintError(error: unknown): PrintError {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();
  if (lower.includes('installed app') || lower.includes('needs the app')) {
    return new PrintError('unavailable', message);
  }
  if (
    lower.includes('could not reach') ||
    lower.includes('did not answer') ||
    lower.includes('nothing is listening') ||
    lower.includes('not on the same') ||
    lower.includes('closed the connection') ||
    lower.includes('not accepted')
  ) {
    return new PrintError('unreachable', message);
  }
  if (lower.includes('page range') || lower.includes('outside the document') || lower.includes('selects no pages')) {
    return new PrintError('range', message);
  }
  if (
    lower.includes('not a format') ||
    lower.includes('old office') ||
    lower.includes('cannot accept') ||
    lower.includes('refused')
  ) {
    return new PrintError('unsupported', message);
  }
  return new PrintError('unknown', message || 'The printer did not accept the request.');
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toPrintError(error);
  }
}

/* ------------------------------------------------------------------ shares */

export function takeSharedFiles(): Promise<ShareEntry[]> {
  return run(() => requireEngine().takeSharedFiles());
}

export function dismissSharedFiles(): Promise<void> {
  return run(() => requireEngine().dismissSharedFiles());
}

export function onIncomingShare(listener: (payload: { count: number }) => void): { remove(): void } {
  return requireEngine().addListener('onIncomingShare', listener);
}

/* --------------------------------------------------------------- discovery */

export function discoverPrinters(windowMs = 8000): Promise<PrinterInfo[]> {
  return run(() => requireEngine().discoverPrinters(windowMs));
}

export function queryCapabilities(uri: string): Promise<PrinterCaps> {
  return run(() => requireEngine().queryCapabilities(uri));
}

export function addManualPrinter(uri: string, name?: string | null): Promise<PrinterInfo & { caps: PrinterCaps }> {
  return run(() => requireEngine().addManualPrinter(uri, name ?? null));
}

export function getSavedPrinters(): Promise<PrinterInfo[]> {
  return run(() => requireEngine().getSavedPrinters());
}

export function removeSavedPrinter(uri: string): Promise<void> {
  return run(() => requireEngine().removeSavedPrinter(uri));
}

export function setDefaultPrinter(uri: string | null): Promise<void> {
  return run(() => requireEngine().setDefaultPrinter(uri));
}

export function getDefaultPrinter(): Promise<string | null> {
  return run(() => requireEngine().getDefaultPrinter());
}

/* -------------------------------------------------------------------- jobs */

export function submitPrint(request: SubmitRequest): Promise<SubmitResult> {
  return run(() => requireEngine().submitPrint(request));
}

export function startWatchingJob(uri: string, jobId: number): Promise<void> {
  return run(() => requireEngine().startWatchingJob(uri, jobId));
}

export function stopWatchingJob(uri: string, jobId: number): Promise<void> {
  return run(() => requireEngine().stopWatchingJob(uri, jobId));
}

export function cancelJob(uri: string, jobId: number): Promise<void> {
  return run(() => requireEngine().cancelJob(uri, jobId));
}

export function listSystemJobs(): Promise<JobEntry[]> {
  return run(() => requireEngine().listSystemJobs());
}

export function getJobLog(): Promise<JobEntry[]> {
  return run(() => requireEngine().getJobLog());
}

export function clearJobLog(): Promise<void> {
  return run(() => requireEngine().clearJobLog());
}

export function onJobState(listener: (payload: JobStateEvent) => void): { remove(): void } {
  return requireEngine().addListener('onJobState', listener);
}

/* --------------------------------------------------------- page subsetting */

/**
 * Ordered page subset through the PDF engine — the manual-duplex wizard
 * prints 8, 6, 4, 2 in that order, and only the deep copier keeps both the
 * order and the page resources.
 */
export async function subsetPages(uri: string, pages: number[]): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pdf = require('expo-modules-core').requireOptionalNativeModule?.('PdfArena');
  if (!pdf?.subsetPages) {
    throw new PrintError('unavailable', 'Page subsetting needs the installed app.');
  }
  try {
    return (await pdf.subsetPages(uri, pages, null)) as string;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    throw new PrintError('range', message);
  }
}
