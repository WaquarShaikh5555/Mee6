import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';

import {
  defaultReload,
  formatList,
  planManualDuplex,
  reloadInstructions,
  reloadStylesFor,
  testSheetPages,
  type Binding,
  type OutputFace,
  type ReloadStyle,
} from '@/print/duplex';
import { submitPrint, subsetPages, type SubmitResult } from '@/print/engine';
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
  sources: string;
  printerUri?: string;
  binding?: string;
};

type Stage = 'setup' | 'pass1-sent' | 'pass2-sent';

/**
 * Manual Double Print — the two-pass wizard for single-sided printers.
 *
 * The plan comes from `src/print/duplex.ts` (physical simulation tested);
 * this screen's job is to submit each pass in exactly the planned order —
 * blanks included, so every sheet feeds in position — and to put the reload
 * instructions between the passes where the person's hands are.
 *
 * Nothing here claims the paper is aligned: pass two only starts when they
 * say so, and the test sheet exists because feed orientation is a property
 * of *their* printer, not of any spec.
 */
export default function ManualDuplexScreen() {
  const theme = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<Params>();

  const sources = useMemo(() => {
    try {
      return JSON.parse(params.sources) as { mode: string; paths: string[]; name?: string };
    } catch {
      return null;
    }
  }, [params.sources]);

  const [binding, setBinding] = useState<Binding>(params.binding === 'short' ? 'short' : 'long');
  const [output, setOutput] = useState<OutputFace>('face-down');
  const [reload, setReload] = useState<ReloadStyle>(
    defaultReload(params.binding === 'short' ? 'short' : 'long', 'face-down'),
  );
  const [reverseFronts, setReverseFronts] = useState(false);
  const [copies, setCopies] = useState(1);
  const [stage, setStage] = useState<Stage>('setup');
  const [busy, setBusy] = useState<1 | 2 | 'test' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<SubmitResult | null>(null);

  const usable = sources?.mode === 'pdf' && sources.paths.length === 1;
  const sourcePath = sources?.paths[0] ?? '';

  // The wizard prints one-sided passes; the printer's own duplex never runs.
  const pages = useMemo(() => {
    if (!usable) return [];
    // A wizard without a page count still works: the native side validates
    // against the real document and rejects a range that overshoots. For the
    // plan we need concrete numbers — 1..N comes from the options screen's
    // probe when present; here we plan over a generous fixed span only after
    // a successful test, so instead we plan lazily in submit using the real
    // count returned by subset errors. To keep the UI honest we ask the
    // engine for the count through a probe on mount.
    return [] as number[];
  }, [usable]);

  const [pageCount, setPageCount] = useState<number | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  useMemo(() => {
    // Probing is async; kicked off below in an effect-like lazy call.
    return null;
  }, []);

  // Probe the document once.
  useState(() => {
    if (!usable) return;
    void (async () => {
      try {
        const engine = await import('@/pdf/engine');
        const probe = await engine.probe(sourcePath);
        setPageCount(probe.pages);
      } catch (err) {
        setProbeError(
          err instanceof Error ? err.message : 'The document could not be read for planning.',
        );
      }
    })();
  });

  const plan = useMemo(() => {
    if (!pageCount || pageCount < 1) return null;
    const selected = Array.from({ length: pageCount }, (_, index) => index + 1);
    try {
      return planManualDuplex(selected, { binding, output, reload, reverseFronts, copies });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That combination cannot be planned.');
      return null;
    }
  }, [pageCount, binding, output, reload, reverseFronts, copies]);

  const reloadGuide = reloadInstructions(reload, output);
  const styles = reloadStylesFor(binding);

  const changeBinding = (next: Binding) => {
    setBinding(next);
    setReload(defaultReload(next, output));
  };

  const changeOutput = (next: OutputFace) => {
    setOutput(next);
    setReload(defaultReload(binding, next));
  };

  const runPass = async (which: 1 | 2 | 'test') => {
    if (!plan && which !== 'test') return;
    setBusy(which);
    setError(null);
    try {
      const sequence =
        which === 'test'
          ? testSheetPages(pageCount ?? 0)
          : (which === 1 ? plan!.pass1 : plan!.pass2).map((page) => page ?? 0);
      const sliced = await subsetPages(sourcePath, sequence);
      const outcome = await submitPrint({
        mode: 'pdf',
        sourcePaths: [sliced],
        sourceMime: 'application/pdf',
        sourceName:
          which === 'test'
            ? 'Print test sheet'
            : which === 1
              ? `${sources?.name ?? 'Document'} — pass 1 (backs)`
              : `${sources?.name ?? 'Document'} — pass 2 (fronts)`,
        destination: params.printerUri ? 'auto' : 'system',
        ippUri: params.printerUri || null,
        options: {
          jobName:
            which === 'test'
              ? 'Print test sheet'
              : which === 1
                ? 'Manual duplex — pass 1'
                : 'Manual duplex — pass 2',
          // Passes are single-sided by definition; duplex mode stays off so
          // the printer never adds its own second side.
          sides: 'one-sided',
          copies: 1,
        },
        watch: true,
      });
      setLastResult(outcome);
      if (which === 1) setStage('pass1-sent');
      if (which === 2) setStage('pass2-sent');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The pass could not be sent.');
    } finally {
      setBusy(null);
    }
  };

  if (!usable) {
    return (
      <Screen>
        <ScreenHeader title="Manual Double Print" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.sm, paddingTop: theme.space.lg }}>
            <Text variant="title3">One PDF at a time</Text>
            <Text variant="body" tone="secondary">
              Manual Double Print works on a single PDF document. Pick one from the print screen, then
              come back.
            </Text>
            <Button label="Back to Print" onPress={() => router.replace('/print')} />
          </View>
        </FadeIn>
      </Screen>
    );
  }

  if (stage === 'pass2-sent') {
    return (
      <Screen
        footer={
          <View style={{ gap: theme.space.sm }}>
            <Button label="Done" onPress={() => router.replace('/print')} />
            <Button label="See jobs" variant="ghost" onPress={() => router.push('/print/jobs')} />
          </View>
        }
      >
        <ScreenHeader title="Manual Double Print" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.lg, paddingTop: theme.space.lg }}>
            <Card>
              <View style={{ gap: theme.space.sm }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                  <Ionicons name="checkmark-circle" size={22} color={theme.colors.success} />
                  <Text variant="headline">Pass 2 sent</Text>
                </View>
                <Text variant="body" tone="secondary">
                  {lastResult?.message ??
                    'The fronts are on their way. Check the first sheet: sides paired, order reading 1, 2, 3…'}
                </Text>
                <Text variant="body" tone="secondary">
                  If a pair came out on the wrong side or the order ran backwards, run the test sheet
                  again and switch the reload style — that switch is exactly what it is for.
                </Text>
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

  if (stage === 'pass1-sent' && plan) {
    return (
      <Screen
        footer={
          <View style={{ gap: theme.space.sm }}>
            <Button
              label="Pass 1 sent — reload done, print pass 2"
              icon="print-outline"
              loading={busy === 2}
              onPress={() => void runPass(2)}
            />
            <Button
              label="Back to the plan"
              variant="ghost"
              onPress={() => setStage('setup')}
            />
          </View>
        }
      >
        <ScreenHeader title="Reload the paper" />
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.lg, paddingTop: theme.space.lg }}>
            <Card>
              <View style={{ gap: theme.space.md }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                  <Ionicons name="swap-horizontal" size={22} color={theme.colors.lagoon} />
                  <Text variant="headline">{reloadGuide.title}</Text>
                </View>
                {reloadGuide.steps.map((step, index) => (
                  <View key={index} style={{ flexDirection: 'row', gap: theme.space.sm }}>
                    <Badge label={`${index + 1}`} tone="lagoon" />
                    <Text variant="body" tone="secondary" style={{ flex: 1 }}>
                      {step}
                    </Text>
                  </View>
                ))}
              </View>
            </Card>

            <Card>
              <View style={{ gap: theme.space.sm }}>
                <Text variant="subhead" tone="secondary">
                  What pass 1 printed
                </Text>
                <Text variant="body">{plan.pass1Label}</Text>
                <Text variant="caption" tone="tertiary">
                  Pass 2 will print {plan.pass2Label.toLowerCase()} on the same sheets, so the document
                  reads 1, 2, 3… when you are done.
                </Text>
              </View>
            </Card>

            {lastResult ? (
              <Card>
                <Text variant="body" tone="secondary">
                  {lastResult.message}
                </Text>
              </Card>
            ) : null}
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
        <View style={{ gap: theme.space.sm }}>
          <Button
            label={plan ? `Print pass 1 — ${plan.pass1Label.toLowerCase()}` : 'Print pass 1'}
            icon="print-outline"
            loading={busy === 1 || busy === 'test'}
            disabled={!plan}
            onPress={() => void runPass(1)}
          />
          <Button
            label="Print the test sheet first"
            variant="secondary"
            loading={busy === 'test'}
            disabled={!pageCount}
            onPress={() => void runPass('test')}
          />
        </View>
      }
    >
      <ScreenHeader title="Manual Double Print" back />
      <FadeIn offset={8}>
        <View style={{ gap: theme.space.sm, paddingTop: theme.space.sm, paddingBottom: theme.space.lg }}>
          <Text variant="title3">Two passes, one sheet of paper</Text>
          <Text variant="body" tone="secondary">
            The backs print first, in alternating order — not the document reversed. Then you reload the
            stack exactly as instructed and the fronts land on their mates.
          </Text>
        </View>
      </FadeIn>

      <FadeIn offset={8}>
        <Card style={{ marginBottom: theme.space.lg }}>
          <View style={{ gap: theme.space.md }}>
            <Row label="Binding">
              <SegmentedControl
                options={[
                  { value: 'long', label: 'Long-edge' },
                  { value: 'short', label: 'Short-edge' },
                ]}
                value={binding}
                onChange={(value) => changeBinding(value as Binding)}
                accessibilityLabel="Binding"
              />
            </Row>
            <Row label="Pages land in the tray">
              <SegmentedControl
                options={[
                  { value: 'face-down', label: 'Printed side down' },
                  { value: 'face-up', label: 'Printed side up' },
                ]}
                value={output}
                onChange={(value) => changeOutput(value as OutputFace)}
                accessibilityLabel="Output face"
              />
            </Row>
            <Row label="Reload style">
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm }}>
                {styles.map((style) => (
                  <Pressable
                    key={style}
                    onPress={() => setReload(style)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: reload === style }}
                    style={{
                      paddingHorizontal: theme.space.md,
                      paddingVertical: theme.space.sm,
                      borderRadius: theme.radius.md,
                      borderWidth: 1,
                      borderColor: reload === style ? theme.colors.lagoon : theme.colors.border,
                      backgroundColor:
                        reload === style ? theme.colors.lagoonSubtle : theme.colors.surface,
                    }}
                  >
                    <Text variant="subhead" tone={reload === style ? 'lagoon' : 'secondary'}>
                      {styleLabel(style)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </Row>
            <View style={{ flexDirection: 'row', gap: theme.space.lg, flexWrap: 'wrap' }}>
              <Pressable
                onPress={() => setReverseFronts((value) => !value)}
                accessibilityRole="switch"
                accessibilityState={{ checked: reverseFronts }}
                style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}
              >
                <Ionicons
                  name={reverseFronts ? 'checkbox' : 'square-outline'}
                  size={20}
                  color={reverseFronts ? theme.colors.lagoon : theme.colors.textTertiary}
                />
                <Text variant="body">Tray stacks the other way</Text>
              </Pressable>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                <Pressable
                  onPress={() => setCopies((value) => Math.max(1, value - 1))}
                  accessibilityLabel="One fewer copy"
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: theme.radius.md,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text variant="headline">−</Text>
                </Pressable>
                <Text variant="headline" tabular>
                  {copies}
                </Text>
                <Pressable
                  onPress={() => setCopies((value) => Math.min(20, value + 1))}
                  accessibilityLabel="One more copy"
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: theme.radius.md,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text variant="headline">+</Text>
                </Pressable>
                <Text variant="body" tone="secondary">
                  copies
                </Text>
              </View>
            </View>
          </View>
        </Card>
      </FadeIn>

      {probeError ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <Text variant="body" tone="danger">
              {probeError}
            </Text>
          </Card>
        </FadeIn>
      ) : null}

      {plan ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <View style={{ gap: theme.space.md }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                <Ionicons name="layers-outline" size={18} color={theme.colors.lagoon} />
                <Text variant="headline">The plan</Text>
                <Badge label={`${plan.sheetsPerCopy * copies} sheet(s)`} tone="lagoon" />
              </View>

              <PassBlock label="Pass 1 — backs, printed first" pagesText={formatList(nonNull(plan.pass1))} />
              <View
                style={{
                  flexDirection: 'row',
                  gap: theme.space.sm,
                  alignItems: 'center',
                  paddingVertical: theme.space.xs,
                }}
              >
                <Ionicons name="arrow-down" size={16} color={theme.colors.textTertiary} />
                <Text variant="caption" tone="tertiary">
                  {reloadGuide.title}
                </Text>
              </View>
              <PassBlock label="Pass 2 — fronts, after the reload" pagesText={formatList(nonNull(plan.pass2))} />

              <View style={{ gap: theme.space.xs, paddingTop: theme.space.sm }}>
                <Text variant="subhead" tone="secondary">
                  {reloadGuide.title}
                </Text>
                {reloadGuide.steps.map((step, index) => (
                  <View key={index} style={{ flexDirection: 'row', gap: theme.space.sm }}>
                    <Badge label={`${index + 1}`} tone="lagoon" />
                    <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
                      {step}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          </Card>
        </FadeIn>
      ) : (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <Text variant="body" tone="secondary">
              {pageCount === null ? 'Reading the document to plan the passes…' : 'Planning…'}
            </Text>
          </Card>
        </FadeIn>
      )}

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
        <Card style={{ marginBottom: theme.space.xl }}>
          <View style={{ gap: theme.space.sm }}>
            <Text variant="subhead">Before any real pages</Text>
            <Text variant="caption" tone="tertiary">
              The test sheet prints the document’s first sheet only. Check two things: the printed side
              faces the way the reload step says, and the pair reads front-then-back. Wrong? Switch the
              reload style above — that is what it is for.
            </Text>
          </View>
        </Card>
      </FadeIn>
    </Screen>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.sm }}>
      <Text variant="subhead" tone="secondary">
        {label}
      </Text>
      {children}
    </View>
  );
}

function PassBlock({ label, pagesText }: { label: string; pagesText: string }) {
  const theme = useTheme();
  return (
    <View
      style={{
        gap: 2,
        padding: theme.space.md,
        borderRadius: theme.radius.md,
        backgroundColor: theme.colors.surfaceSunken,
      }}
    >
      <Text variant="caption" tone="secondary">
        {label}
      </Text>
      <Text variant="headline" tabular>
        {pagesText}
      </Text>
    </View>
  );
}

function nonNull(pages: (number | null)[]): number[] {
  return pages.filter((page): page is number => page !== null);
}

function styleLabel(style: ReloadStyle): string {
  switch (style) {
    case 'as-is':
      return 'As it lies';
    case 'spin':
      return 'Spin 180°';
    case 'over-long':
      return 'Turn like a page';
    case 'over-short':
      return 'Flip end-over-end';
    default:
      return style;
  }
}
