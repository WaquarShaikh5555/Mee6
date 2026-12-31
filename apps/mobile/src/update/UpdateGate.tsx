import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { UpdateSheet } from './UpdateSheet';
import { useUpdate } from './useUpdate';
import { installedVersion, type UpdateInfo } from './version';

/** How long the app is left alone before it asks about an update. */
const SETTLE_MS = 1200;

/** How often an open app asks again. A release that lands while it is open shows up. */
const RECHECK_MS = 15 * 60 * 1000;

/**
 * The update prompt, mounted once at the root, above sign-in: it runs whether
 * or not anyone is signed in, including on the first launch after install.
 *
 * It checks a moment after the app opens, again whenever the app comes back to
 * the foreground (after Android's settings, or a long pause), and every 15
 * minutes while it stays open. Each check is quiet when there is nothing new,
 * and never replaces a download or permission step that is already under way.
 */
export function UpdateGate() {
  const { check, phase, dismissed, start, later, grant, refreshPermission } = useUpdate();

  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [installed, setInstalled] = useState(() => installedVersion());
  const lastCheck = useRef(0);
  const busyStatus = useRef<string>('idle');

  // Keep the latest phase where the timers can read it without re-subscribing.
  useEffect(() => {
    busyStatus.current = phase.status;
  }, [phase.status]);

  const runCheck = useCallback(() => {
    const status = busyStatus.current;
    if (status === 'downloading' || status === 'permission' || status === 'installing') return;
    lastCheck.current = Date.now();
    void check();
  }, [check]);

  useEffect(() => {
    const timer = setTimeout(runCheck, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [runCheck]);

  // The offer arrives from the hook; keep the last one so the sheet can keep
  // showing it while a download, a permission step or a failure is in progress.
  useEffect(() => {
    if (phase.status === 'idle' || phase.status === 'checking') return;

    setInfo(phase.info);
    if (phase.status === 'available') setInstalled(phase.installed);
  }, [phase]);

  const onActive = useCallback(() => {
    // Coming back from Android's install-permission settings: pick up the grant.
    void refreshPermission();
    if (Date.now() - lastCheck.current >= RECHECK_MS) runCheck();
  }, [refreshPermission, runCheck]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') onActive();
    });
    const interval = setInterval(() => {
      if (AppState.currentState === 'active') runCheck();
    }, RECHECK_MS);

    return () => {
      subscription.remove();
      clearInterval(interval);
    };
  }, [onActive, runCheck]);

  const visible = !dismissed && phase.status !== 'idle' && phase.status !== 'checking' && info !== null;

  return (
    <UpdateSheet
      visible={visible}
      info={info}
      installed={installed}
      phase={phase}
      onLater={later}
      onUpdate={() => void start()}
      onGrant={grant}
    />
  );
}
