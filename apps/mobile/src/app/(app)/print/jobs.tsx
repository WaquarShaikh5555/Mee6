import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { View } from 'react-native';

import {
  cancelJob,
  clearJobLog,
  getJobLog,
  listSystemJobs,
  onJobState,
  stopWatchingJob,
  type JobEntry,
} from '@/print/engine';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { Card } from '@/ui/Card';
import { FadeIn } from '@/ui/motion';
import { Screen } from '@/ui/Screen';
import { ScreenHeader } from '@/ui/ScreenHeader';
import { Text } from '@/ui/Text';
import { useTheme } from '@/theme/ThemeProvider';

/**
 * Jobs — what this app sent, and what the printers said back.
 *
 * Two origins, one honest list: IPP jobs this app watches itself, and jobs
 * the Android print service owns (states only — the system does not expose
 * progress). A job that was accepted stays "queued" until a printer says
 * otherwise; nothing here turns a submission into a success.
 */
export default function PrintJobsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const [jobs, setJobs] = useState<JobEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [log, system] = await Promise.all([getJobLog(), listSystemJobs()]);
      const seen = new Set(log.map((job) => job.id));
      setJobs([...log, ...system.filter((job) => !seen.has(job.id))]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The job list could not be read.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      const subscription = onJobState(() => {
        void refresh();
      });
      return () => subscription.remove();
    }, [refresh]),
  );

  const cancel = async (job: JobEntry) => {
    if (!job.uri || job.jobId === undefined) return;
    setCanceling(job.id);
    try {
      await cancelJob(job.uri, job.jobId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The job could not be canceled.');
    } finally {
      setCanceling(null);
    }
  };

  const active = jobs.filter(
    (job) => job.state === 'queued' || job.state === 'printing' || job.state === 'paused',
  );
  const settled = jobs.filter(
    (job) => job.state === 'finished' || job.state === 'failed' || job.state === 'canceled',
  );

  return (
    <Screen>
      <ScreenHeader title="Print jobs" />
      <FadeIn offset={8}>
        <View style={{ gap: theme.space.sm, paddingTop: theme.space.lg, paddingBottom: theme.space.lg }}>
          <Text variant="title3">Jobs</Text>
          <Text variant="body" tone="secondary">
            Accepted means the printer took the job — finished means the printer says it is done. The
            two are never reported as one.
          </Text>
        </View>
      </FadeIn>

      {error ? (
        <FadeIn offset={8}>
          <Card style={{ marginBottom: theme.space.lg }}>
            <Text variant="body" tone="danger">
              {error}
            </Text>
          </Card>
        </FadeIn>
      ) : null}

      {jobs.length === 0 ? (
        <FadeIn offset={8}>
          <Card>
            <View style={{ gap: theme.space.sm, alignItems: 'center', paddingVertical: theme.space.md }}>
              <Ionicons name="documents-outline" size={28} color={theme.colors.textTertiary} />
              <Text variant="body" tone="secondary" align="center">
                Nothing has been printed from this app yet.
              </Text>
              <Button label="Back to Print" variant="ghost" onPress={() => router.replace('/print')} />
            </View>
          </Card>
        </FadeIn>
      ) : null}

      {active.length > 0 ? (
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.sm, paddingBottom: theme.space.lg }}>
            <Text variant="subhead" tone="secondary">
              In progress
            </Text>
            {active.map((job) => (
              <Card key={job.id}>
                <View style={{ gap: theme.space.sm }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: theme.space.sm,
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, flex: 1 }}>
                      <Ionicons
                        name={job.state === 'printing' ? 'print' : 'time-outline'}
                        size={18}
                        color={theme.colors.lagoon}
                      />
                      <Text variant="headline" numberOfLines={1} style={{ flex: 1 }}>
                        {job.name}
                      </Text>
                    </View>
                    <Badge label={stateLabel(job.state)} tone={stateTone(job.state)} />
                  </View>
                  <Text variant="caption" tone="secondary">
                    {job.printer ?? 'System print dialog'} · {job.message}
                  </Text>
                  {job.origin === 'ipp' && job.jobId !== undefined ? (
                    <View style={{ flexDirection: 'row', gap: theme.space.sm }}>
                      <Button
                        label="Cancel job"
                        variant="destructive"
                        size="md"
                        loading={canceling === job.id}
                        onPress={() => void cancel(job)}
                      />
                      <Button
                        label="Stop watching"
                        variant="ghost"
                        size="md"
                        onPress={() => {
                          if (job.uri) void stopWatchingJob(job.uri, job.jobId!).catch(() => undefined);
                        }}
                      />
                    </View>
                  ) : null}
                </View>
              </Card>
            ))}
          </View>
        </FadeIn>
      ) : null}

      {settled.length > 0 ? (
        <FadeIn offset={8}>
          <View style={{ gap: theme.space.sm, paddingBottom: theme.space.xl }}>
            <Text variant="subhead" tone="secondary">
              Earlier
            </Text>
            {settled.map((job) => (
              <Card key={`${job.id}-${job.updatedAt ?? job.createdAt ?? 0}`}>
                <View style={{ gap: theme.space.xs }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: theme.space.sm,
                    }}
                  >
                    <Text variant="headline" numberOfLines={1} style={{ flex: 1 }}>
                      {job.name}
                    </Text>
                    <Badge label={stateLabel(job.state)} tone={stateTone(job.state)} />
                  </View>
                  <Text variant="caption" tone="secondary">
                    {job.printer ?? 'System print dialog'} · {job.message}
                  </Text>
                </View>
              </Card>
            ))}
            <Button
              label="Clear history"
              variant="ghost"
              onPress={() => {
                void clearJobLog()
                  .then(refresh)
                  .catch(() => undefined);
              }}
            />
          </View>
        </FadeIn>
      ) : null}
    </Screen>
  );
}

function stateLabel(state: JobEntry['state']): string {
  switch (state) {
    case 'queued':
      return 'Queued';
    case 'printing':
      return 'Printing';
    case 'paused':
      return 'Paused';
    case 'finished':
      return 'Printer: done';
    case 'failed':
      return 'Failed';
    case 'canceled':
      return 'Canceled';
    default:
      return state;
  }
}

function stateTone(state: JobEntry['state']): 'lagoon' | 'success' | 'warning' | 'danger' | 'neutral' {
  switch (state) {
    case 'finished':
      return 'success';
    case 'failed':
      return 'danger';
    case 'paused':
      return 'warning';
    case 'canceled':
      return 'neutral';
    default:
      return 'lagoon';
  }
}
