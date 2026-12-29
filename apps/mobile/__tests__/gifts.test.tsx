/**
 * Pro gifts from the owner.
 *
 * The popup must say who sent the gift and how long it lasts, must not appear
 * for anyone signed out, and must be marked seen only when the person taps
 * "Got it" — so a gift that was not read is shown again next time.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ThemeProvider } from '@/theme/ThemeProvider';
import { GiftGate } from '@/gifts/GiftGate';
import { acknowledgeGift, fetchPendingGifts, giftMessage } from '@/gifts/service';

const mockRpc = jest.fn();
let mockStatus: 'signedIn' | 'signedOut' = 'signedIn';

jest.mock('@/auth/supabaseClient', () => ({
  isSupabaseConfigured: () => true,
  getSupabaseClient: () => ({ rpc: (...args: unknown[]) => mockRpc(...args) }),
}));

jest.mock('@/auth/AuthProvider', () => ({
  useAuth: () => ({ status: mockStatus }),
}));

jest.mock('@/admin/service', () => ({
  fetchMyAccess: jest.fn(async () => ({
    signedIn: true,
    isAdmin: false,
    blocked: false,
    proUntil: '2026-11-19T00:00:00.000Z',
  })),
}));

jest.mock('@/ads/serverPro', () => ({
  setServerProUntil: jest.fn(),
}));

const GIFT = {
  id: '3c1a9f2e-7b6d-4e8a-9f10-2a4b5c6d7e8f',
  sender_name: 'Waquar Shaikh',
  days: 30,
  created_at: '2026-10-20T06:00:00.000Z',
};

async function wrap() {
  return await render(
    <ThemeProvider>
      <GiftGate />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = 'signedIn';
});

describe('the gift message', () => {
  it('names the sender and the number of days', () => {
    expect(
      giftMessage({ id: '1', senderName: 'Waquar Shaikh', days: 30, createdAt: '' }),
    ).toBe('You have been gifted 30 days of Pro subscription by Waquar Shaikh.');
  });
});

describe('fetching gifts', () => {
  it('asks the server for unseen gifts for the signed-in person', async () => {
    mockRpc.mockResolvedValueOnce({ data: [GIFT], error: null });

    const gifts = await fetchPendingGifts();

    expect(mockRpc).toHaveBeenCalledWith('my_pending_gifts');
    expect(gifts).toEqual([
      { id: GIFT.id, senderName: 'Waquar Shaikh', days: 30, createdAt: GIFT.created_at },
    ]);
  });

  it('returns nothing when the server errors, so nothing is shown wrongly', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    expect(await fetchPendingGifts()).toEqual([]);
  });

  it('marks a gift seen through the acknowledge function', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: null });

    expect(await acknowledgeGift(GIFT.id)).toBe(true);
    expect(mockRpc).toHaveBeenCalledWith('acknowledge_pro_gift', { p_id: GIFT.id });
  });
});

describe('the popup', () => {
  it('shows the gift once the person is signed in', async () => {
    mockRpc.mockResolvedValue({ data: [GIFT], error: null });

    await wrap();

    expect(
      await screen.findByText(
        'You have been gifted 30 days of Pro subscription by Waquar Shaikh.',
      ),
    ).toBeTruthy();
  });

  it('does not look for gifts when nobody is signed in', async () => {
    mockStatus = 'signedOut';
    mockRpc.mockResolvedValue({ data: [GIFT], error: null });

    await wrap();
    await act(async () => {});

    expect(mockRpc).not.toHaveBeenCalled();
    expect(screen.queryByText(/gifted/)).toBeNull();
  });

  it('marks the gift seen only when the person taps Got it', async () => {
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'my_pending_gifts') return { data: [GIFT], error: null };
      return { data: null, error: null };
    });

    await wrap();
    await screen.findByText(/gifted 30 days/);

    expect(mockRpc).not.toHaveBeenCalledWith('acknowledge_pro_gift', expect.anything());

    fireEvent.press(screen.getByText('Got it'));

    await waitFor(() =>
      expect(mockRpc).toHaveBeenCalledWith('acknowledge_pro_gift', { p_id: GIFT.id }),
    );
    await waitFor(() => expect(screen.queryByText(/gifted 30 days/)).toBeNull());
  });

  it('shows nothing when there are no gifts', async () => {
    mockRpc.mockResolvedValue({ data: [], error: null });

    await wrap();
    await act(async () => {});

    expect(screen.queryByText(/gifted/)).toBeNull();
  });
});
