/**
 * Print feature tests: the option maths that decides what a printer gets,
 * and the screens' first render — including the honest "needs the installed
 * app" path the preview must take instead of crashing.
 */

import { render, screen } from '@testing-library/react-native';
import type { ReactNode } from 'react';

const mockStorage = new Map<string, string>();

jest.mock('@/lib/storage', () => ({
  storage: {
    get: async (key: string) => mockStorage.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockStorage.set(key, value);
    },
    remove: async (key: string) => {
      mockStorage.delete(key);
    },
  },
}));

const mockParams: Record<string, string> = {};
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();

jest.mock('expo-router', () => {
  const Stack = Object.assign(
    ({ children }: { children?: ReactNode }) => <>{children}</>,
    { Screen: () => null },
  );
  return {
    Stack,
    Redirect: ({ href }: { href: string }) => {
      mockReplace(href);
      return null;
    },
    Link: ({ children }: { children: ReactNode }) => <>{children}</>,
    useRouter: () => ({
      push: mockPush,
      replace: mockReplace,
      back: mockBack,
      canGoBack: () => true,
    }),
    useFocusEffect: (callback: () => void | (() => void)) => {
      // Run the effect once for these single-render tests.
      jest.fn(callback);
    },
    useLocalSearchParams: () => mockParams,
  };
});

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '0.1.0' } },
}));
jest.mock('expo-system-ui', () => ({ setBackgroundColorAsync: jest.fn().mockResolvedValue(undefined) }));

import { ThemeProvider } from '@/theme/ThemeProvider';
import {
  choicesFor,
  formatPageSet,
  isOptionAvailable,
  mediaLabel,
  parsePageRange,
} from '@/print/catalog';
import type { PrinterCaps } from '@/print/engine';

// Import after mocks are registered.
import PrintScreen from '@/app/(app)/print/index';
import PrintOptionsScreen from '@/app/(app)/print/options';
import ManualDuplexScreen from '@/app/(app)/print/manual-duplex';

function Providers({ children }: { children: ReactNode }) {
  return <ThemeProvider>{children}</ThemeProvider>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStorage.clear();
  for (const key of Object.keys(mockParams)) delete mockParams[key];
});

describe('page ranges', () => {
  it('parses the forms the field advertises', () => {
    expect(parsePageRange('1-4,7', 10)).toEqual([1, 2, 3, 4, 7]);
    expect(parsePageRange('3', 10)).toEqual([3]);
    expect(parsePageRange('all', 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(parsePageRange('', 4)).toEqual([1, 2, 3, 4]);
  });

  it('refuses ranges a printer must not be asked to guess', () => {
    expect(() => parsePageRange('5-2', 10)).toThrow(/backwards/);
    expect(() => parsePageRange('99', 10)).toThrow(/not a page between 1 and 10/);
    expect(() => parsePageRange('1-99', 10)).toThrow(/outside the document/);
    expect(() => parsePageRange('x', 10)).toThrow(/not a page/);
    expect(() => parsePageRange(',,', 10)).toThrow(/selects no pages/);
  });

  it('formats page sets compactly, in order', () => {
    expect(formatPageSet([7, 1, 2, 3, 4])).toBe('1-4,7');
    expect(formatPageSet([8, 6, 4, 2])).toBe('2,4,6,8');
    expect(formatPageSet([1])).toBe('1');
  });
});

describe('capability gating', () => {
  const caps = {
    uri: 'ipp://p/ipp/print',
    makeModel: 'Test Printer',
    state: 'idle',
    stateReasons: [],
    acceptingJobs: true,
    formats: ['application/pdf'],
    sides: ['one-sided', 'two-sided-long-edge'],
    duplex: true,
    colorModes: ['auto', 'monochrome'],
    qualities: [4],
    media: ['iso_a4_210x297mm'],
    mediaDefault: 'iso_a4_210x297mm',
    trays: [],
    mediaTypes: [],
    resolutions: [],
    orientations: [3],
    scalings: [],
    numberUp: [1],
    copiesRange: [1, 99],
    operations: [2, 11],
    borderlessMedia: [],
    supportsIppPdf: true,
  } satisfies PrinterCaps;

  it('shows only what the printer declared', () => {
    expect(isOptionAvailable(caps, 'sides')).toBe(true);
    expect(isOptionAvailable(caps, 'media')).toBe(true);
    // Declared a single value = no real choice to offer.
    expect(isOptionAvailable(caps, 'quality')).toBe(false);
    expect(isOptionAvailable(caps, 'orientation')).toBe(false);
    expect(isOptionAvailable(caps, 'numberUp')).toBe(false);
    expect(isOptionAvailable(caps, 'tray')).toBe(false);
    expect(isOptionAvailable(caps, 'scaling')).toBe(false);
    // Unknown printer: nothing is claimed.
    expect(isOptionAvailable(null, 'sides')).toBe(false);
  });

  it('filters static choices against the supported list', () => {
    expect(choicesFor([{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], ['b'])).toEqual([
      { value: 'b', label: 'B' },
    ]);
    // Not declared at all = no options, not "everything".
    expect(choicesFor([{ value: 'a', label: 'A' }], [])).toEqual([]);
  });

  it('names media keywords people recognise', () => {
    expect(mediaLabel('iso_a4_210x297mm')).toBe('A4');
    expect(mediaLabel('some_maker_custom')).toBe('some_maker_custom');
  });
});

describe('print screens', () => {
  it('the entry screen says plainly that the preview cannot print', async () => {
    await render(
      <Providers>
        <PrintScreen />
      </Providers>,
    );

    expect(await screen.findByText('Wireless printing')).toBeTruthy();
    expect(
      screen.getByText(
        'Printing needs the installed app — this preview cannot reach printers from here.',
      ),
    ).toBeTruthy();
  });

  it('the options screen explains itself when nothing was chosen', async () => {
    await render(
      <Providers>
        <PrintOptionsScreen />
      </Providers>,
    );

    expect(await screen.findByText('Nothing chosen yet')).toBeTruthy();
    expect(
      screen.getByText(
        'Pick a document or photos first — they arrive here from the share sheet or the pickers.',
      ),
    ).toBeTruthy();
  });

  it('the wizard refuses anything but one PDF', async () => {
    mockParams.sources = JSON.stringify({ mode: 'photo', paths: ['file:///one.jpg'] });
    await render(
      <Providers>
        <ManualDuplexScreen />
      </Providers>,
    );

    expect(await screen.findByText('One PDF at a time')).toBeTruthy();
    expect(
      screen.getByText(
        'Manual Double Print works on a single PDF document. Pick one from the print screen, then come back.',
      ),
    ).toBeTruthy();
  });
});
