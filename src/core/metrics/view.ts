// Turns the activity snapshot and the storage count into display rows: labels and formatted values with stable ids, so
// the webview script only puts text into place and tests find a row without pinning its wording.
import { VERSION_KINDS, type VersionKind } from '../../model';
import type { ActivitySnapshot, SkipKey } from './aggregate';
import type { CensusCounts, CensusResult } from './census';
import { SAMPLE_LIMIT, type DurationSummary } from './durations';

/** One line of the page. */
export interface MetricsViewRow {
  /** Stable, unique on the page. */
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

/** A titled block of rows. */
export interface MetricsViewGroup {
  readonly title: string;
  readonly rows: readonly MetricsViewRow[];
}

/** Everything the page shows, as text. */
export interface MetricsView {
  /** `Since HH:MM`: when metrics were turned on. */
  readonly since: string;
  /** Whether the storage count is still running. */
  readonly counting: boolean;
  readonly groups: readonly MetricsViewGroup[];
}

/**
 * Where the storage count is: running (with its totals so far, once it has any), done (`countedAt`, epoch milliseconds,
 * is when it finished), or failed with no numbers to show.
 */
export type CensusState =
  | { readonly state: 'counting'; readonly running?: CensusResult }
  | { readonly state: 'done'; readonly result: CensusResult; readonly countedAt: number }
  | { readonly state: 'failed' };

/** What the view is built from. */
export interface ViewInput {
  readonly activity: ActivitySnapshot;
  readonly census: CensusState;
}

const KIND_LABELS: Readonly<Record<VersionKind, string>> = {
  save: 'Saves',
  original: 'Originals',
  disk: 'Changes made outside VS Code',
  beforeRestore: 'Before a restore',
  checkpoint: 'Checkpoints',
};

/**
 * The order and wording of the skip rows. A reason with no count has no row. The hooks stop a save inside a history
 * folder ('storage'); the store skips one that got through ('insideStorage'). One wording, two ids. A record, so a new
 * reason or setting block (another branch adds one) fails to compile until it has a row: an unlabelled key would
 * otherwise count and never show.
 */
const SKIP_LABELS: Record<SkipKey, string> = {
  unchanged: 'Saves skipped, unchanged',
  // A later save or any other write during the read: the bytes read may not be the save's own.
  superseded: 'Saves skipped, file changed again before it was read',
  // A held write whose second holds a version that is not plain: a checkpoint, note, original, before-restore or an agent's.
  keptMarked: 'Saves skipped, kept an existing checkpoint, note or original',
  exclude: 'Saves skipped, excluded',
  excludeDotFiles: 'Saves skipped, dot file',
  enabled: 'Saves skipped, history off',
  storage: 'Saves skipped, inside a history folder',
  tooLarge: 'Saves skipped, file too large',
  missing: 'Saves skipped, file missing',
  insideStorage: 'Saves skipped, inside a history folder',
  moved: 'Saves skipped, storage moved',
  eligibilityChanged: 'Saves skipped, settings changed',
  deferred: 'Saves held for the merge window',
};

/** Builds the page's rows. */
export function buildView(input: ViewInput): MetricsView {
  const { activity, census } = input;
  const since = new Date(activity.since);
  return {
    since: `Since ${twoDigits(since.getHours())}:${twoDigits(since.getMinutes())}`,
    counting: census.state === 'counting',
    groups: [
      { title: 'Storage', rows: storageRows(census) },
      { title: 'Activity', rows: activityRows(activity) },
      { title: 'Write speed', rows: speedRows(activity) },
    ],
  };
}

function storageRows(census: CensusState): MetricsViewRow[] {
  if (census.state === 'failed') {
    return [{ id: 'storage.failed', label: "Couldn't count the storage. The output channel says why.", value: '' }];
  }
  const rows: MetricsViewRow[] = [];
  if (census.state === 'counting') {
    rows.push({ id: 'storage.counting', label: 'Counting...', value: '' });
  }
  const result = census.state === 'done' ? census.result : census.running;
  if (result === undefined) {
    return rows;
  }
  const { total } = result;
  rows.push(
    { id: 'storage.files', label: 'Files with history', value: formatCount(total.files) },
    { id: 'storage.versions', label: 'Versions', value: formatCount(total.versions) },
    { id: 'storage.plain', label: 'Versions as plain files', value: formatCount(total.plainVersions) },
    { id: 'storage.zipped', label: 'Versions in zips', value: formatCount(total.zippedVersions) },
    { id: 'storage.size', label: 'Size on disk', value: formatBytes(total.bytes) },
    { id: 'storage.oldest', label: 'Oldest version', value: formatDate(total.oldest) },
    { id: 'storage.newest', label: 'Newest version', value: formatDate(total.newest) },
    { id: 'storage.zipsNeedingRepair', label: 'Zips that need repair', value: formatCount(result.zipsNeedingRepair) },
  );
  // Only when a zip couldn't be read: that says nothing about the zip, so it is told apart from one that needs repair.
  if (result.zipsUnreadable > 0) {
    rows.push({ id: 'storage.zipsUnreadable', label: "Zips that couldn't be read", value: formatCount(result.zipsUnreadable) });
  }
  // Only when the count had to leave folders out: the other numbers are then short by what those folders held.
  if (result.foldersUnreadable > 0) {
    rows.push({ id: 'storage.foldersUnreadable', label: "Folders that couldn't be read", value: formatCount(result.foldersUnreadable) });
  }
  result.owners.forEach((owner, index) => {
    rows.push({ id: `storage.owner.${index}`, label: owner.name, value: ownerValue(owner) });
  });
  // The time a finished count ends, so a Refresh that finds nothing new still shows that it ran.
  if (census.state === 'done') {
    rows.push({ id: 'storage.countedAt', label: 'Counted at', value: formatTime(new Date(census.countedAt)) });
  }
  return rows;
}

function ownerValue(counts: CensusCounts): string {
  return `${formatCount(counts.versions)} versions of ${formatCount(counts.files)} files, ${formatBytes(counts.bytes)}`;
}

function activityRows(activity: ActivitySnapshot): MetricsViewRow[] {
  const rows: MetricsViewRow[] = [
    { id: 'activity.written', label: 'Versions written', value: formatCount(activity.written) },
    { id: 'activity.immediate', label: 'Written right away', value: formatCount(activity.immediate) },
    { id: 'activity.held', label: 'Written at the end of a window', value: formatCount(activity.held) },
    { id: 'activity.archived', label: 'Written into zips', value: formatCount(activity.archived) },
  ];
  for (const kind of VERSION_KINDS) {
    if (activity.writtenByKind[kind] > 0) {
      rows.push({ id: `activity.kind.${kind}`, label: KIND_LABELS[kind], value: formatCount(activity.writtenByKind[kind]) });
    }
  }
  // Insertion order is the row order: the keys are names, never integer-like.
  for (const [key, label] of Object.entries(SKIP_LABELS) as [SkipKey, string][]) {
    const count = activity.skipped[key] ?? 0;
    if (count > 0) {
      rows.push({ id: `activity.skipped.${key}`, label, value: formatCount(count) });
    }
  }
  rows.push(
    { id: 'activity.purged', label: 'Versions purged', value: formatCount(activity.purgedVersions) },
    { id: 'activity.bytes', label: 'Content written', value: formatBytes(activity.bytes) },
    { id: 'activity.failed', label: 'Failed writes', value: formatCount(activity.failed) },
    { id: 'activity.errors', label: 'Errors logged', value: formatCount(activity.errors) },
  );
  return rows;
}

function speedRows(activity: ActivitySnapshot): MetricsViewRow[] {
  return [
    { id: 'speed.write', label: 'Write time: median, 95th percentile, max', value: formatSpread(activity.write) },
    { id: 'speed.rate', label: 'Write rate', value: activity.bytesPerSecond === undefined ? 'none yet' : `${formatBytes(activity.bytesPerSecond)}/s` },
    { id: 'speed.lock', label: 'Waiting for a zip lock', value: formatSpread(activity.lockWait) },
    { id: 'speed.rewrite', label: 'Rewriting a zip', value: formatSpread(activity.rewrite) },
    { id: 'speed.purge', label: 'Purge', value: formatSpread(activity.purge) },
    { id: 'speed.sweep', label: 'Sweeps that checked a folder', value: formatSpread(activity.sweep) },
    { id: 'speed.note', label: 'Percentiles from', value: `the last ${formatCount(SAMPLE_LIMIT)} samples` },
  ];
}

function formatSpread(durations: DurationSummary): string {
  const { median, p95, max } = durations;
  if (median === undefined || p95 === undefined || max === undefined) {
    return 'none yet';
  }
  return `${formatMs(median)} / ${formatMs(p95)} / ${formatMs(max)}`;
}

function formatMs(ms: number): string {
  const rounded = ms < 1 ? Number(ms.toFixed(2)) : ms < 100 ? Number(ms.toFixed(1)) : Math.round(ms);
  return `${formatCount(rounded)} ms`;
}

/** A whole or decimal number with grouping commas, the same on every machine. */
function formatCount(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${formatCount(unit === 0 ? Math.round(value) : Number(value.toFixed(1)))} ${units[unit] ?? 'B'}`;
}

function formatDate(time: number | undefined): string {
  if (time === undefined) {
    return 'none';
  }
  const date = new Date(time);
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/** The local time of day as `HH:MM:SS`. */
function formatTime(date: Date): string {
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
