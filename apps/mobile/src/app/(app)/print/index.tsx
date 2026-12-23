import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, Pressable, TextInput, View } from 'react-native';

import {
  addManualPrinter,
  dismissSharedFiles,
  discoverPrinters,
  getSavedPrinters,
  isPrintAvailable,
  onIncomingShare,
  takeSharedFiles,
  type PrintSources,
  type PrinterInfo,
  type ShareEntry,
} from '@/print/engine';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { Card } from '@/ui/Card';
import { FadeIn, STAGGER_MS } from '@/ui/motion';
import { Screen } from '@/ui/Screen';
import { ScreenHeader } from '@/ui/ScreenHeader';
import { Text } from '@/ui/Text';
import { useTheme } from '@/theme/ThemeProvider';

/**
 * Print — where a job starts.
 *
 * Three ways in, in the order people actually use them: something shared
 * into the app, a file or photos picked here, or a printer added by hand.
 * The printer list shows only what was found or saved; capabilities are
 * queried after a tap, never assumed from the name.
 */
export default function PrintScreen() {
  const theme = useTheme();
  const router = useRouter();
  const available = isPrintAvailable();

  const [shares, setShares] = useState<ShareEntry[]>([]);
  const [printers, setPrinters] = useState<PrinterInfo[]>([]);
  const [defaultUri, setDefaultUri] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [manual, setManual] = useState('');
  const [adding, setAdding] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [busyUri, setBusyUri] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!available) return;
    try {
      const [queued, saved, fallback] = await Promise.all([
        takeSharedFiles(),
        getSavedPrinters(),
        import('@/print/engine').then((m) => m.getDefaultPrinter()),
      ]);
      setShares(queued);
      setPrinters(saved);
      setDefaultUri(fallback);
    } catch {
      // The screens below explain the unavailable case; a failed read of the
      // saved list just shows it empty.
    }
  }, [available]);

  useEffect(() => {
    void refresh();
    if (!available) return;
    const subscription = onIncomingShare(() => {
      void (async () => {
        try {
          setShares(await takeSharedFiles());
        } catch {
          /* the banner simply stays until the next successful read */
        }
      })();
    });
    return () => subscription.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available]);

  const openSources = (sources: PrintSources) => {
    router.push({
      pathname: '/print/options',
      params: { sources: JSON.stringify(sources) },
    });
  };

  const pickDocument = async () => {
    try {
      const DocumentPicker = await import('expo-document-picker');
      const result = await DocumentPicker.getDocumentAsync({
        type: [
          'application/pdf',
          'text/*',
          'application/msword',
          'application/vnd.ms-excel',
          'application/vnd.ms-powerpoint',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        ],
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled || result.assets.length === 0) return;
      const first = result.assets[0]!;
      openSources({
        mode: first.mimeType === 'application/pdf' ? 'pdf' : 'doc',
        paths: result.assets.map((asset) => asset.uri),
        mime: first.mimeType ?? undefined,
        name: first.name,
      });
    } catch (error) {
      setScanError(error instanceof Error ? error.message : 'The file picker could not open.');
    }
  };

  const pickPhotos = async () => {
    try {
      const ImagePicker = await import('expo-image-picker');
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        setScanError('Photo access is needed to print pictures — allow it in Settings, then try again.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        quality: 1,
      });
      if (result.canceled || result.assets.length === 0) return;
      openSources({ mode: 'photo', paths: result.assets.map((asset) => asset.uri) });
    } catch (error) {
      setScanError(error instanceof Error ? error.message : 'The photo picker could not open.');
    }
  };

  const scan = useCallback(async () => {
    setScanning(true);
    setScanError(null);
    try {
      const found = await discoverPrinters(8000);
      setPrinters((current) => {
        const byUri = new Map(current.map((printer) => [printer.uri, printer]));
        for (const printer of found) byUri.set(printer.uri, printer);
        return [...byUri.values()];
      });
      if (found.length === 0) {
        setScanError(
          'No printers answered on this Wi-Fi. If your printer uses Wi-Fi Direct, join its network in the phone’s Wi-Fi settings and come back — scanning runs again by itself — or add it by its address.',
        );
      }
    } catch (error) {
      setScanError(error instanceof Error ? error.message : 'Scanning failed.');
    } finally {
      setScanning(false);
    }
  }, []);

  /**
   * Find printers starts where finding printers starts: the phone's own Wi-Fi
   * settings. Joining the printer's network (Wi-Fi Direct printers have their
   * own) is the step that makes it visible, so the app sends the person there
   * instead of asking them to hop back and forth — and scans the moment they
   * return, whatever network they ended up on.
   */
  const wifiScanPending = useRef(false);

  useEffect(() => {
    if (!available) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && wifiScanPending.current) {
        wifiScanPending.current = false;
        void scan();
      }
    });
    return () => subscription.remove();
  }, [available, scan]);

  const findPrinters = async () => {
    wifiScanPending.current = true;
    try {
      await Linking.sendIntent('android.settings.WIFI_SETTINGS');
    } catch {
      // Some skins refuse the settings action — scan here so the button still
      // does something useful instead of dead-ending.
      wifiScanPending.current = false;
      await scan();
    }
  };

  const addManual = async () => {
    const address = manual.trim();
    if (address === '') {
      setManualError('Type the printer’s address, e.g. ipp://192.168.1.20:631/ipp/print');
      return;
    }
    setAdding(true);
    setManualError(null);
    try {
      const added = await addManualPrinter(address, null);
      setPrinters((current) => [...current.filter((p) => p.uri !== added.uri), added]);
      setManual('');
    } catch (error) {
      setManualError(error instanceof Error ? error.message : 'That address did not answer.');
    } finally {
      setAdding(false);
    }
  };

  const choosePrinter = async (printer: PrinterInfo) => {
    setBusyUri(printer.uri);
    setScanError(null);
    try {
      // Prove it answers before carrying it into the options screen.
      const { queryCapabilities } = await import('@/print/engine');
      await queryCapabilities(printer.uri);
      const sharePayload =
        shares.length > 0
          ? JSON.stringify({
              mode: shares[0]!.kind === 'text' ? 'doc' : shares[0]!.mime?.startsWith('image/') ? 'photo' : 'doc',
              paths: shares.filter((s) => s.kind === 'file').map((s) => s.path!),
              name: shares[0]?.name ?? undefined,
              mime: shares[0]?.mime ?? undefined,
              text: shares.find((s) => s.kind === 'text')?.text ?? undefined,
            } satisfies PrintSources)
          : null;
      await dismissSharedFiles().catch(() => undefined);
      setShares([]);
      router.push({
        pathname: '/print/options',
        params: { printerUri: printer.uri, ...(sharePayload ? { sources: sharePayload } : {}) },
      });
    } catch (error) {
      setScanError(
        (error instanceof Error ? error.message : 'That printer did not answer.') +
          ' Check it is on and on the same network.',
      );
    } finally {
      setBusyUri(null);
    }
  };

  const continueShares = () => {
    const files = shares.filter((entry) => entry.kind === 'file');
    const text = shares.find((entry) => entry.kind === 'text');
    if (files.length > 0) {
      const first = files[0]!;
      openSources({
        mode: first.mime?.startsWith('image/') ? 'photo' : first.mime === 'application/pdf' ? 'pdf' : 'doc',
        paths: files.map((entry) => entry.path!),
        mime: first.mime ?? undefined,
        name: first.name ?? undefined,
      });
    } else if (text) {
      openSources({
        mode: 'doc',
        paths: [],
        name: 'Shared text',
        mime: 'text/plain',
        text: text.text ?? '',
      });
    }
    void dismissSharedFiles().catch(() => undefined);
    setShares([]);
  };

  const shareErrors = shares.filter((entry) => entry.kind === 'error');
  const shareFiles = shares.filter((entry) => entry.kind !== 'error');

  if (!available) {
    return (
      <Screen>
        <ScreenHeader title="Print" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.sm, paddingTop: theme.space.lg }}>
            <Text variant="display" serif>
              Wireless printing
            </Text>
            <Text variant="body" tone="secondary">
              Printing needs the installed app — this preview cannot reach printers from here.
            </Text>
          </View>
        </FadeIn>
      </Screen>
    );
  }

  return (
    <Screen
      footer={
        <View style={{ gap: theme.space.sm }}>
          <Button label="Print a document" icon="document-text-outline" onPress={() => void pickDocument()} />
          <Button
            label="Print photos"
            icon="images-outline"
            variant="secondary"
            onPress={() => void pickPhotos()}
          />
        </View>
      }
    >
      <ScreenHeader
        title="Print"
        right={
          <Pressable
            onPress={() => router.push('/print/jobs')}
            accessibilityLabel="Open print jobs"
            hitSlop={12}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
          >
            <Ionicons name="list-outline" size={18} color={theme.colors.textSecondary} />
            <Text variant="caption" tone="secondary">
              Jobs
            </Text>
          </Pressable>
        }
      />

      <FadeIn offset={8}>
        <View style={{ gap: theme.space.sm, paddingTop: theme.space.lg, paddingBottom: theme.space.xl }}>
          <Text variant="display" serif>
            Wireless printing
          </Text>
          <Text variant="body" tone="secondary">
            Send PDFs, photos, text and Office files to any printer on this network — or to the system
            print dialog for printers the phone already knows.
          </Text>
        </View>
      </FadeIn>

      {shares.length > 0 ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <View style={{ gap: theme.space.sm }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                <Ionicons name="share-outline" size={18} color={theme.colors.lagoon} />
                <Text variant="headline">Shared into the app</Text>
              </View>
              {shareFiles.map((entry) => (
                <Text key={entry.id} variant="body" tone="secondary">
                  {entry.name ?? 'Shared file'}
                  {entry.size ? ` · ${Math.max(1, Math.round(entry.size / 1024))} KB` : ''}
                </Text>
              ))}
              {shareErrors.map((entry) => (
                <Text key={entry.id} variant="body" tone="danger">
                  {entry.message ?? 'That file could not be imported.'}
                </Text>
              ))}
              {shareFiles.length > 0 ? (
                <Button label="Continue to print" onPress={continueShares} />
              ) : (
                <Button
                  label="Dismiss"
                  variant="ghost"
                  onPress={() => {
                    void dismissSharedFiles().catch(() => undefined);
                    setShares([]);
                  }}
                />
              )}
            </View>
          </Card>
        </FadeIn>
      ) : null}

      {scanError ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <Text variant="body" tone="danger">
              {scanError}
            </Text>
          </Card>
        </FadeIn>
      ) : null}

      <FadeIn offset={8} delay={STAGGER_MS}>
        <View style={{ paddingBottom: theme.space.lg }}>
          <Text variant="subhead" tone="secondary" style={{ marginBottom: theme.space.sm }}>
            Printers
          </Text>
          {printers.length === 0 ? (
            <Card>
              <Text variant="body" tone="secondary">
                No printers yet. Scan the network, or add one by the address shown on its panel.
              </Text>
            </Card>
          ) : (
            <View style={{ gap: theme.space.sm }}>
              {printers.map((printer) => (
                <Card key={printer.uri} onPress={() => void choosePrinter(printer)}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: theme.space.sm,
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                        <Text variant="headline" numberOfLines={1}>
                          {printer.name}
                        </Text>
                        {defaultUri === printer.uri ? <Badge label="Default" tone="lagoon" /> : null}
                      </View>
                      <Text variant="caption" tone="tertiary" numberOfLines={1}>
                        {printer.makeModel ?? printer.uri}
                      </Text>
                    </View>
                    {busyUri === printer.uri ? (
                      <Ionicons name="hourglass-outline" size={18} color={theme.colors.textTertiary} />
                    ) : (
                      <Ionicons name="chevron-forward" size={18} color={theme.colors.textTertiary} />
                    )}
                  </View>
                </Card>
              ))}
            </View>
          )}
        </View>
      </FadeIn>

      <FadeIn offset={8} delay={STAGGER_MS * 2}>
        <View style={{ gap: theme.space.sm, paddingBottom: theme.space.xl }}>
          <Button
            label={scanning ? 'Looking for printers…' : 'Find printers on this network'}
            icon="wifi-outline"
            variant="secondary"
            loading={scanning}
            onPress={() => void findPrinters()}
          />
          <Text variant="caption" tone="tertiary">
            Opens your phone’s Wi-Fi settings so you can join the printer’s network — Wi-Fi Direct
            printers broadcast their own. Come back to the app and the scan runs by itself, about
            eight seconds.
          </Text>

          <View style={{ height: theme.space.md }} />

          <Text variant="subhead" tone="secondary">
            Add by address
          </Text>
          <View style={{ flexDirection: 'row', gap: theme.space.sm, alignItems: 'center' }}>
            <View
              style={{
                flex: 1,
                borderRadius: theme.radius.md,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface,
                paddingHorizontal: theme.space.md,
              }}
            >
              <TextInput
                value={manual}
                onChangeText={setManual}
                placeholder="ipp://192.168.1.20:631/ipp/print"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Printer address"
                style={{
                  fontFamily: theme.fontFamily.sans,
                  fontSize: theme.typography.body.fontSize,
                  color: theme.colors.text,
                  paddingVertical: theme.space.md,
                }}
              />
            </View>
            <Button
              label="Add"
              variant="secondary"
              fullWidth={false}
              loading={adding}
              onPress={() => void addManual()}
            />
          </View>
          {manualError ? (
            <Text variant="caption" tone="danger">
              {manualError}
            </Text>
          ) : null}
        </View>
      </FadeIn>
    </Screen>
  );
}
