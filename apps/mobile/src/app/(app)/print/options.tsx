import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Pressable, TextInput, View } from 'react-native';

import {
  cancelJob,
  onJobState,
  queryCapabilities,
  startWatchingJob,
  submitPrint,
  PrintError,
  type JobStateEvent,
  type PrintOptions as EngineOptions,
  type PrintSources,
  type PrinterCaps,
  type SubmitResult,
} from '@/print/engine';
import {
  COLOR_CHOICES,
  NUMBER_UP_CHOICES,
  ORIENTATION_CHOICES,
  PAPER_CHOICES,
  PHOTO_PLACEMENT_CHOICES,
  QUALITY_CHOICES,
  SCALING_CHOICES,
  SIDES_CHOICES,
  choicesFor,
  isOptionAvailable,
  mediaLabel,
  parsePageRange,
} from '@/print/catalog';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { Card } from '@/ui/Card';
import { FadeIn } from '@/ui/motion';
import { Screen } from '@/ui/Screen';
import { ScreenHeader } from '@/ui/ScreenHeader';
import { SegmentedControl } from '@/ui/SegmentedControl';
import { Text } from '@/ui/Text';
import { useTheme } from '@/theme/ThemeProvider';

type Params = {
  sources?: string;
  printerUri?: string;
};

function Row({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.sm, paddingBottom: theme.space.md }}>
      <Text variant="subhead" tone="secondary">
        {label}
      </Text>
      {children}
    </View>
  );
}

/**
 * The print workflow: what is being printed, on what printer, with which
 * settings — then the honest result.
 *
 * Every option here is gated by a capability the printer actually declared;
 * with no printer chosen, only the universal ones appear and the job goes
 * through the system print dialog, where the person picks the printer.
 */
export default function PrintOptionsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<Params>();

  const sources: PrintSources | null = useMemo(() => {
    if (!params.sources) return null;
    try {
      return JSON.parse(params.sources) as PrintSources;
    } catch {
      return null;
    }
  }, [params.sources]);

  const [caps, setCaps] = useState<PrinterCaps | null>(null);
  const [capsLoading, setCapsLoading] = useState(Boolean(params.printerUri));
  const [capsError, setCapsError] = useState<string | null>(null);
  const [pdfPages, setPdfPages] = useState<number | null>(null);

  const [copies, setCopies] = useState('1');
  const [collate, setCollate] = useState(true);
  const [pageRange, setPageRange] = useState('');
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [sides, setSides] = useState('one-sided');
  const [colorMode, setColorMode] = useState('auto');
  const [quality, setQuality] = useState(4);
  const [orientation, setOrientation] = useState(3);
  const [scaling, setScaling] = useState('auto');
  const [numberUp, setNumberUp] = useState(1);
  const [media, setMedia] = useState('');
  const [tray, setTray] = useState('');
  const [mediaType, setMediaType] = useState('');

  const [photoPlacement, setPhotoPlacement] = useState<'fit' | 'fill' | 'center'>('fit');
  const [photoPerSheet, setPhotoPerSheet] = useState(1);
  const [photoMono, setPhotoMono] = useState(false);
  const [photoBorder, setPhotoBorder] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [jobState, setJobState] = useState<JobStateEvent | null>(null);
  const [canceling, setCanceling] = useState(false);

  const isPhoto = sources?.mode === 'photo';
  const isSinglePdf = sources?.mode === 'pdf' && sources.paths.length === 1;

  useEffect(() => {
    let alive = true;
    if (!params.printerUri) {
      setCaps(null);
      setCapsLoading(false);
      return;
    }
    setCapsLoading(true);
    setCapsError(null);
    queryCapabilities(params.printerUri)
      .then((value) => {
        if (!alive) return;
        setCaps(value);
        setMedia(value.mediaDefault ?? value.media[0] ?? '');
        const firstSides = value.sides[0];
        if (firstSides) setSides(firstSides);
        const firstColor = value.colorModes[0];
        if (firstColor) setColorMode(firstColor);
        const firstQuality = value.qualities.includes(4) ? 4 : value.qualities[0];
        if (firstQuality) setQuality(firstQuality);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setCapsError(err instanceof Error ? err.message : 'The printer did not answer.');
      })
      .finally(() => alive && setCapsLoading(false));
    return () => {
      alive = false;
    };
  }, [params.printerUri]);

  // Page count for the range field — only a single PDF can be probed.
  useEffect(() => {
    if (!isSinglePdf || !sources) return;
    let alive = true;
    void (async () => {
      try {
        const engine = await import('@/pdf/engine');
        const probe = await engine.probe(sources.paths[0]!);
        if (alive) setPdfPages(probe.pages);
      } catch {
        if (alive) setPdfPages(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [isSinglePdf, sources]);

  useEffect(() => {
    if (!result?.jobId || !result.mode || result.mode !== 'ipp') return;
    const subscription = onJobState((event) => setJobState(event));
    void startWatchingJob(params.printerUri!, result.jobId).catch(() => undefined);
    return () => subscription.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.jobId, result?.mode]);

  const buildOptions = (): EngineOptions => {
    const options: EngineOptions = { jobName: sources?.name ?? 'Shaikh’s print' };
    const copiesNumber = Number(copies);
    if (Number.isInteger(copiesNumber) && copiesNumber > 0) options.copies = copiesNumber;
    if (copiesNumber > 1) options.collate = collate;
    if (isOptionAvailable(caps, 'sides')) options.sides = sides;
    if (isOptionAvailable(caps, 'colorMode')) options.colorMode = colorMode;
    if (isOptionAvailable(caps, 'quality')) options.quality = quality;
    if (isOptionAvailable(caps, 'orientation')) options.orientation = orientation;
    if (isOptionAvailable(caps, 'scaling')) options.scaling = scaling;
    if (isOptionAvailable(caps, 'numberUp') && numberUp > 1) options.numberUp = numberUp;
    if (media) options.media = media;
    if (tray) options.tray = tray;
    if (mediaType) options.mediaType = mediaType;
    return options;
  };

  const doSubmit = async () => {
    if (!sources) return;
    setError(null);
    setRangeError(null);

    let range: string | null = null;
    if (isSinglePdf && pageRange.trim() && pdfPages !== null) {
      try {
        const pages = parsePageRange(pageRange, pdfPages);
        range = pages.length === pdfPages ? null : pageRange.trim();
      } catch (err) {
        setRangeError(err instanceof Error ? err.message : 'That page range is not valid.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const outcome = await submitPrint({
        mode: sources.mode,
        sourcePaths: sources.paths,
        sourceMime: sources.mime,
        sourceName: sources.name,
        sourceText: sources.text,
        destination: params.printerUri ? 'auto' : 'system',
        ippUri: params.printerUri ?? null,
        pageRange: range,
        options: buildOptions(),
        photo: isPhoto
          ? {
              media: media || undefined,
              perSheet: photoPerSheet,
              placement: photoPlacement,
              border: photoBorder ? 8 : 0,
              mono: photoMono,
              quality: 88,
            }
          : undefined,
        watch: true,
      });
      setResult(outcome);
    } catch (err) {
      setError(
        err instanceof PrintError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'The job could not be sent.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const doCancel = async () => {
    if (!result?.jobId || !params.printerUri) return;
    setCanceling(true);
    try {
      await cancelJob(params.printerUri, result.jobId);
      setJobState((current) =>
        current
          ? { ...current, state: 'canceled', message: 'Canceled.', terminal: true }
          : current,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The job could not be canceled.');
    } finally {
      setCanceling(false);
    }
  };

  const mediaChoices = useMemo(() => {
    const known = choicesFor(PAPER_CHOICES, caps?.media ?? []);
    const extra = (caps?.media ?? [])
      .filter((value) => !PAPER_CHOICES.some((choice) => choice.value === value))
      .map((value) => ({ value, label: mediaLabel(value) }));
    return [...known, ...extra];
  }, [caps]);

  if (!sources) {
    return (
      <Screen>
        <ScreenHeader title="Print" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.sm, paddingTop: theme.space.lg }}>
            <Text variant="title3">Nothing chosen yet</Text>
            <Text variant="body" tone="secondary">
              Pick a document or photos first — they arrive here from the share sheet or the pickers.
            </Text>
            <Button label="Back to Print" onPress={() => router.replace('/print')} />
          </View>
        </FadeIn>
      </Screen>
    );
  }

  if (result) {
    const watching = result.mode === 'ipp' && jobState !== null;
    return (
      <Screen
        footer={
          <View style={{ gap: theme.space.sm }}>
            {result.mode === 'ipp' && result.jobId !== null && jobState && !jobState.terminal ? (
              <Button
                label="Cancel this job"
                variant="destructive"
                loading={canceling}
                onPress={() => void doCancel()}
              />
            ) : (
              <Button label="Done" onPress={() => router.replace('/print')} />
            )}
            <Button label="See all jobs" variant="ghost" onPress={() => router.push('/print/jobs')} />
          </View>
        }
      >
        <ScreenHeader title="Job" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.lg, paddingTop: theme.space.lg }}>
            <Card>
              <View style={{ gap: theme.space.sm }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                  <Ionicons
                    name={
                      result.mode === 'ipp'
                        ? jobState?.state === 'finished'
                          ? 'checkmark-circle'
                          : jobState?.state === 'failed'
                            ? 'close-circle'
                            : 'paper-plane'
                        : 'print'
                    }
                    size={22}
                    color={
                      jobState?.state === 'failed'
                        ? theme.colors.danger
                        : jobState?.state === 'finished'
                          ? theme.colors.success
                          : theme.colors.lagoon
                    }
                  />
                  <Text variant="headline">
                    {result.mode === 'ipp'
                      ? jobState
                        ? stateTitle(jobState.state)
                        : 'Sent to the printer'
                      : 'System print dialog'}
                  </Text>
                  {result.mode === 'ipp' && result.jobId !== null ? (
                    <Badge label={`Job ${result.jobId}`} tone="lagoon" />
                  ) : null}
                </View>
                <Text variant="body" tone="secondary">
                  {watching ? jobState!.message : result.message}
                </Text>
                {jobState && jobState.sheets !== null ? (
                  <Text variant="caption" tone="tertiary">
                    {jobState.sheets} sheet(s) reported done by the printer.
                  </Text>
                ) : null}
              </View>
            </Card>
            {error ? (
              <Card>
                <Text variant="body" tone="danger">
                  {error}
                </Text>
              </Card>
            ) : null}
          </View>
        </FadeIn>
      </Screen>
    );
  }

  return (
    <Screen
      footer={
        <Button
          label={submitting ? 'Sending…' : isPhoto ? 'Print photos' : 'Print'}
          icon="print-outline"
          loading={submitting}
          onPress={() => void doSubmit()}
        />
      }
    >
      <ScreenHeader title="Print options" back />
      <FadeIn offset={8}>
        <View style={{ gap: theme.space.sm, paddingTop: theme.space.sm, paddingBottom: theme.space.lg }}>
          <Text variant="title3" numberOfLines={2}>
            {sources.name ?? (isPhoto ? `${sources.paths.length} photo(s)` : 'Document')}
          </Text>
          <View style={{ flexDirection: 'row', gap: theme.space.sm, flexWrap: 'wrap' }}>
            <Badge
              label={
                params.printerUri
                  ? caps?.supportsIppPdf
                    ? 'Direct to printer'
                    : 'System print path'
                  : 'System print dialog'
              }
              tone="lagoon"
            />
            {caps?.duplex ? <Badge label="Duplex capable" tone="success" /> : null}
            {caps && !caps.acceptingJobs ? <Badge label="Not accepting jobs" tone="warning" /> : null}
          </View>
        </View>
      </FadeIn>

      {capsLoading ? (
        <FadeIn offset={8}>
          <Card>
            <Text variant="body" tone="secondary">
              Asking the printer what it can do…
            </Text>
          </Card>
        </FadeIn>
      ) : null}
      {capsError ? (
        <FadeIn offset={8}>
          <Card>
            <Text variant="body" tone="danger">
              {capsError}
            </Text>
          </Card>
        </FadeIn>
      ) : null}

      {error ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <Text variant="body" tone="danger">
              {error}
            </Text>
          </Card>
        </FadeIn>
      ) : null}

      <FadeIn offset={8}>
        <Card style={{ marginBottom: theme.space.lg }}>
          <View style={{ gap: theme.space.md }}>
            <Row label="Copies">
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.md }}>
                <Stepper value={copies} onChange={setCopies} min={1} max={99} />
                {Number(copies) > 1 ? (
                  <Pressable
                    onPress={() => setCollate((value) => !value)}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: collate }}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}
                  >
                    <Ionicons
                      name={collate ? 'checkbox' : 'square-outline'}
                      size={20}
                      color={collate ? theme.colors.lagoon : theme.colors.textTertiary}
                    />
                    <Text variant="body">Collate sets</Text>
                  </Pressable>
                ) : null}
              </View>
            </Row>

            {isSinglePdf && pdfPages !== null ? (
              <Row label={`Page range (document has ${pdfPages})`}>
                <TextInput
                  value={pageRange}
                  onChangeText={(value) => {
                    setPageRange(value);
                    setRangeError(null);
                  }}
                  placeholder="All — or e.g. 1-4,7"
                  placeholderTextColor={theme.colors.textTertiary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel="Page range"
                  style={{
                    fontFamily: theme.fontFamily.sans,
                    fontSize: theme.typography.body.fontSize,
                    color: theme.colors.text,
                    borderWidth: 1,
                    borderColor: rangeError ? theme.colors.danger : theme.colors.border,
                    borderRadius: theme.radius.md,
                    backgroundColor: theme.colors.surface,
                    paddingHorizontal: theme.space.md,
                    paddingVertical: theme.space.md,
                  }}
                />
                {rangeError ? (
                  <Text variant="caption" tone="danger">
                    {rangeError}
                  </Text>
                ) : null}
              </Row>
            ) : null}
          </View>
        </Card>
      </FadeIn>

      {isOptionAvailable(caps, 'sides') ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <View style={{ gap: theme.space.md }}>
              <Row label="Sides">
                <SegmentedControl
                  options={choicesFor(SIDES_CHOICES, caps?.sides ?? []).map((choice) => ({
                    value: choice.value,
                    label:
                      choice.value === 'one-sided'
                        ? 'One'
                        : choice.value === 'two-sided-long-edge'
                          ? 'Duplex long'
                          : 'Duplex short',
                  }))}
                  value={sides}
                  onChange={setSides}
                  accessibilityLabel="Sides"
                />
              </Row>
              {caps?.duplex ? (
                <Button
                  label="Manual Double Print — two passes"
                  variant="secondary"
                  icon="swap-horizontal-outline"
                  onPress={() =>
                    router.push({
                      pathname: '/print/manual-duplex',
                      params: {
                        sources: params.sources!,
                        printerUri: params.printerUri ?? '',
                        binding: sides === 'two-sided-short-edge' ? 'short' : 'long',
                      },
                    })
                  }
                />
              ) : (
                <View style={{ flexDirection: 'row', gap: theme.space.sm, alignItems: 'flex-start' }}>
                  <Ionicons name="information-circle-outline" size={16} color={theme.colors.textTertiary} />
                  <Text variant="caption" tone="tertiary" style={{ flex: 1 }}>
                    This printer did not declare duplex. Manual Double Print still works — it prints the
                    backs first, then asks you to reload the paper.
                  </Text>
                </View>
              )}
              {caps && !caps.duplex ? (
                <Button
                  label="Manual Double Print — two passes"
                  variant="secondary"
                  icon="swap-horizontal-outline"
                  onPress={() =>
                    router.push({
                      pathname: '/print/manual-duplex',
                      params: {
                        sources: params.sources!,
                        printerUri: params.printerUri ?? '',
                        binding: 'long',
                      },
                    })
                  }
                />
              ) : null}
            </View>
          </Card>
        </FadeIn>
      ) : (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <View style={{ gap: theme.space.md }}>
              <Button
                label="Manual Double Print — two passes"
                variant="secondary"
                icon="swap-horizontal-outline"
                onPress={() =>
                  router.push({
                    pathname: '/print/manual-duplex',
                    params: {
                      sources: params.sources!,
                      printerUri: params.printerUri ?? '',
                      binding: 'long',
                    },
                  })
                }
              />
              <Text variant="caption" tone="tertiary">
                For any single-sided printer: prints the backs first (8, 6, 4, 2…), asks you to reload the
                paper, then prints the fronts.
              </Text>
            </View>
          </Card>
        </FadeIn>
      )}

      {isPhoto ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <View style={{ gap: theme.space.md }}>
              <Row label="Photos per sheet">
                <SegmentedControl
                  options={NUMBER_UP_CHOICES.filter((choice) =>
                    [1, 2, 4, 6, 8].includes(choice.value),
                  ).map((choice) => ({ value: String(choice.value), label: choice.label.replace(' per sheet', '') }))}
                  value={String(photoPerSheet)}
                  onChange={(value) => setPhotoPerSheet(Number(value))}
                  accessibilityLabel="Photos per sheet"
                />
              </Row>
              <Row label="Placement">
                <SegmentedControl
                  options={PHOTO_PLACEMENT_CHOICES}
                  value={photoPlacement}
                  onChange={(value) => setPhotoPlacement(value as typeof photoPlacement)}
                  accessibilityLabel="Photo placement"
                />
              </Row>
              <View style={{ flexDirection: 'row', gap: theme.space.lg, flexWrap: 'wrap' }}>
                <Pressable
                  onPress={() => setPhotoMono((value) => !value)}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: photoMono }}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}
                >
                  <Ionicons
                    name={photoMono ? 'checkbox' : 'square-outline'}
                    size={20}
                    color={photoMono ? theme.colors.lagoon : theme.colors.textTertiary}
                  />
                  <Text variant="body">Black & white</Text>
                </Pressable>
                <Pressable
                  onPress={() => setPhotoBorder((value) => !value)}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: photoBorder }}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}
                >
                  <Ionicons
                    name={photoBorder ? 'checkbox' : 'square-outline'}
                    size={20}
                    color={photoBorder ? theme.colors.lagoon : theme.colors.textTertiary}
                  />
                  <Text variant="body">White border</Text>
                </Pressable>
              </View>
            </View>
          </Card>
        </FadeIn>
      ) : null}

      <FadeIn offset={8}>
        <Card style={{ marginBottom: theme.space.xl }}>
          <View style={{ gap: theme.space.md }}>
            {isOptionAvailable(caps, 'media') ? (
              <Row label="Paper">
                <ChoiceChips choices={mediaChoices} value={media} onChange={setMedia} />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'tray') ? (
              <Row label="Tray">
                <ChoiceChips
                  choices={(caps?.trays ?? []).map((trayItem) => ({
                    value: trayItem.source,
                    label: trayItem.label ?? trayItem.source,
                  }))}
                  value={tray}
                  onChange={setTray}
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'mediaType') ? (
              <Row label="Paper type">
                <ChoiceChips
                  choices={(caps?.mediaTypes ?? []).map((value) => ({ value, label: mediaLabel(value) }))}
                  value={mediaType}
                  onChange={setMediaType}
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'colorMode') ? (
              <Row label="Colour">
                <SegmentedControl
                  options={choicesFor(COLOR_CHOICES, caps?.colorModes ?? []).map((choice) => ({
                    value: choice.value,
                    label: choice.label === 'Black & white' ? 'B&W' : choice.label,
                  }))}
                  value={colorMode}
                  onChange={setColorMode}
                  accessibilityLabel="Colour mode"
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'quality') ? (
              <Row label="Quality">
                <SegmentedControl
                  options={choicesFor(QUALITY_CHOICES, caps?.qualities ?? []).map((choice) => ({
                    value: String(choice.value),
                    label: choice.label,
                  }))}
                  value={String(quality)}
                  onChange={(value) => setQuality(Number(value))}
                  accessibilityLabel="Print quality"
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'orientation') ? (
              <Row label="Orientation">
                <SegmentedControl
                  options={choicesFor(ORIENTATION_CHOICES, caps?.orientations ?? []).map((choice) => ({
                    value: String(choice.value),
                    label: choice.label,
                  }))}
                  value={String(orientation)}
                  onChange={(value) => setOrientation(Number(value))}
                  accessibilityLabel="Orientation"
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'scaling') ? (
              <Row label="Scaling">
                <ChoiceChips
                  choices={choicesFor(SCALING_CHOICES, caps?.scalings ?? [])}
                  value={scaling}
                  onChange={setScaling}
                />
              </Row>
            ) : null}
            {isOptionAvailable(caps, 'numberUp') && !isPhoto ? (
              <Row label="Pages per sheet">
                <ChoiceChips
                  choices={choicesFor(NUMBER_UP_CHOICES, caps?.numberUp ?? []).map((choice) => ({
                    value: String(choice.value),
                    label: choice.label,
                  }))}
                  value={String(numberUp)}
                  onChange={(value) => setNumberUp(Number(value))}
                />
              </Row>
            ) : null}
            {!caps && !capsLoading ? (
              <Text variant="caption" tone="tertiary">
                No printer chosen — the system dialog will ask which one to use, and offers its own
                settings there.
              </Text>
            ) : null}
          </View>
        </Card>
      </FadeIn>
    </Screen>
  );
}

function stateTitle(state: JobStateEvent['state']): string {
  switch (state) {
    case 'queued':
      return 'Waiting at the printer';
    case 'printing':
      return 'Printing';
    case 'paused':
      return 'Paused at the printer';
    case 'finished':
      return 'Printer reports finished';
    case 'failed':
      return 'Printer reported a failure';
    case 'canceled':
      return 'Canceled';
    default:
      return 'Sent to the printer';
  }
}

function Stepper({
  value,
  onChange,
  min,
  max,
}: {
  value: string;
  onChange: (next: string) => void;
  min: number;
  max: number;
}) {
  const theme = useTheme();
  const current = Math.min(max, Math.max(min, Number(value) || min));
  const step = (delta: number) => onChange(String(Math.min(max, Math.max(min, current + delta))));
  const button = (label: string, delta: number, hint: string) => (
    <Pressable
      onPress={() => step(delta)}
      accessibilityLabel={hint}
      style={{
        width: 40,
        height: 40,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text variant="headline">{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
      {button('−', -1, 'One fewer copy')}
      <TextInput
        value={value}
        onChangeText={onChange}
        keyboardType="number-pad"
        accessibilityLabel="Copies"
        style={{
          minWidth: 48,
          textAlign: 'center',
          fontFamily: theme.fontFamily.sans,
          fontSize: theme.typography.headline.fontSize,
          color: theme.colors.text,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.md,
          backgroundColor: theme.colors.surface,
          paddingHorizontal: theme.space.sm,
          paddingVertical: theme.space.sm,
        }}
      />
      {button('+', 1, 'One more copy')}
    </View>
  );
}

function ChoiceChips({
  choices,
  value,
  onChange,
}: {
  choices: { value: string; label: string }[];
  value: string;
  onChange: (next: string) => void;
}) {
  const theme = useTheme();
  if (choices.length === 0) return null;
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm }}>
      {choices.map((choice) => {
        const active = choice.value === value;
        return (
          <Pressable
            key={choice.value}
            onPress={() => onChange(choice.value)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            style={{
              paddingHorizontal: theme.space.md,
              paddingVertical: theme.space.sm,
              borderRadius: theme.radius.md,
              borderWidth: 1,
              borderColor: active ? theme.colors.lagoon : theme.colors.border,
              backgroundColor: active ? theme.colors.lagoonSubtle : theme.colors.surface,
            }}
          >
            <Text variant="subhead" tone={active ? 'lagoon' : 'secondary'}>
              {choice.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
