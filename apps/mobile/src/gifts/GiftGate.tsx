import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Modal, View } from 'react-native';

import { fetchMyAccess } from '@/admin/service';
import { useAuth } from '@/auth/AuthProvider';
import { setServerProUntil } from '@/ads/serverPro';
import { useTheme } from '@/theme/ThemeProvider';
import { Button } from '@/ui/Button';
import { Text } from '@/ui/Text';
import { acknowledgeGift, fetchPendingGifts, giftMessage, type ProGift } from './service';

/** While the app stays open, look for new gifts at most this often. */
const RECHECK_MS = 5 * 60 * 1000;

/**
 * Shows the owner's Pro gifts, one at a time, to a signed-in person.
 *
 * It checks when someone signs in, when the app comes back to the foreground,
 * and every few minutes while it stays open. A gift is marked seen only after
 * the person taps Got it, so one that was not read is shown again next time.
 */
export function GiftGate() {
  const theme = useTheme();
  const { status } = useAuth();

  const [queue, setQueue] = useState<ProGift[]>([]);
  const [busy, setBusy] = useState(false);
  const lastCheck = useRef(0);
  const signedIn = status === 'signedIn';

  const check = useCallback(async () => {
    lastCheck.current = Date.now();
    const gifts = await fetchPendingGifts();
    if (gifts.length === 0) return;

    setQueue((current) => {
      const known = new Set(current.map((gift) => gift.id));
      return [...current, ...gifts.filter((gift) => !known.has(gift.id))];
    });

    // The server already holds the new Pro window. Pull it now so the Pro
    // gate lifts without waiting for the next launch.
    const access = await fetchMyAccess();
    if (access) setServerProUntil(access.proUntil);
  }, []);

  useEffect(() => {
    if (!signedIn) {
      setQueue([]);
      return;
    }

    void check();

    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && Date.now() - lastCheck.current > 30_000) void check();
    });
    const timer = setInterval(() => {
      if (Date.now() - lastCheck.current >= RECHECK_MS) void check();
    }, RECHECK_MS);

    return () => {
      subscription.remove();
      clearInterval(timer);
    };
  }, [signedIn, check]);

  const current = queue[0];

  async function gotIt() {
    if (!current || busy) return;
    setBusy(true);
    await acknowledgeGift(current.id);
    setQueue((rest) => rest.filter((gift) => gift.id !== current.id));
    setBusy(false);
  }

  return (
    <Modal
      visible={Boolean(current)}
      transparent
      animationType="fade"
      onRequestClose={() => void gotIt()}
      statusBarTranslucent
    >
      <View
        style={{
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          padding: theme.space.xl,
          backgroundColor: 'rgba(0,0,0,0.55)',
        }}
      >
        <View
          accessibilityRole="alert"
          testID="gift-popup"
          style={{
            width: '100%',
            maxWidth: 420,
            gap: theme.space.lg,
            padding: theme.space.xl,
            borderRadius: 20,
            backgroundColor: theme.colors.surfaceRaised,
          }}
        >
          <Text variant="caption" tone="tertiary" style={{ letterSpacing: 1 }}>
            A GIFT FOR YOU
          </Text>
          <Text variant="title2" serif>
            {current ? giftMessage(current) : ''}
          </Text>
          <Text variant="footnote" tone="secondary">
            Pro removes the Pro gate from every feature until the gift runs out.
          </Text>
          <Button label="Got it" onPress={() => void gotIt()} disabled={busy} />
        </View>
      </View>
    </Modal>
  );
}
