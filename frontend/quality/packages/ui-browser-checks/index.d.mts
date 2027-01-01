import type {Download, Locator, Page} from 'playwright';

export const widths: number[];

export type AxeIncomplete = {
  rule: string;
  nodes: number;
  reasons: Partial<Record<'bgOverlap' | 'nonBmp' | 'other', {nodes: number; example: number[] | null}>>;
};

/** Throws a content-free error for a malformed structured diagnostic. */
export function validateAxeIncomplete(rows: unknown): asserts rows is AxeIncomplete[];

type InspectPageOptions = {targets?: string; minimum?: number};
type PageInspection = {issues: string[]; review: string[]};

export function inspectPage(
  page: Page,
  options: InspectPageOptions & {includeAxeIncomplete: true},
): Promise<PageInspection & {axeIncomplete: AxeIncomplete[]}>;

export function inspectPage(
  page: Page,
  options?: InspectPageOptions & {includeAxeIncomplete?: false},
): Promise<PageInspection>;

export function inspectPage(
  page: Page,
  options: InspectPageOptions & {includeAxeIncomplete?: boolean},
): Promise<PageInspection & {axeIncomplete?: AxeIncomplete[]}>;

/**
 * Sample a settled main-document control before scrolling, focus or activation.
 * Set minimum in CSS px (44 for touch, 0 for positive dimensions only).
 * initial describes one measured hit rectangle relative to the visual viewport.
 */
export function assertInitialReach(
  locator: Locator,
  options: {minimum: number},
): Promise<{
  viewport: {width: number; height: number};
  initial: {x: number; y: number; width: number; height: number; uncovered: true};
}>;

/**
 * Sample an exposed touch footprint in the current main-document viewport.
 * Supply an associated native label as surface for a label-driven control.
 * Coordinates are relative to the visual viewport, in CSS pixels.
 */
export function assertTouchReach(
  control: Locator,
  options?: {minimum?: number; surface?: Locator},
): Promise<{
  viewport: {width: number; height: number};
  hit: {x: number; y: number; width: number; height: number};
}>;

export function checkDisclosure(trigger: Locator, panel: Locator): Promise<void>;

type DraftSnapshot = {
  scope: unknown;
  fields: Record<string, unknown>;
  effects?: Record<string, unknown>;
};

type DraftReadback = DraftSnapshot | (() => DraftSnapshot | Promise<DraftSnapshot>);

type DraftIntent =
  | {intent?: 'preserve'; expectedAfter?: never}
  | {intent: 'save' | 'cancel'; expectedAfter: Partial<Pick<DraftSnapshot, 'fields' | 'effects'>>};

export function assertDraftTransition(
  options: DraftIntent & {
    before: DraftReadback;
    action?: () => unknown;
    after: DraftReadback;
    /** Name nonempty arrays in fields, their unique identity key and the other required keys per row. */
    requiredRows?: Record<string, {id: string; fields: readonly string[]}>;
  },
): Promise<void>;

/**
 * Activate the focused trigger by keyboard, observe held-read focus, and verify
 * the visible native focus destination after the controlled response settles.
 * A deliberate Tab move while pending must retain focus and scroll.
 */
export function assertDeferredFocus(options: {
  trigger: Locator;
  pending: () => unknown;
  release: () => unknown;
  settled: () => unknown;
  focus: Locator;
  key?: 'Enter' | 'Space';
  pendingFocus?: Locator;
  move?: {keys: readonly ('Tab' | 'Shift+Tab')[]; focus: Locator};
  /** Also measure a settled pointer hit area of at least this size in CSS pixels. */
  minimum?: number;
}): Promise<void>;

/**
 * Activate an already focused submit control, optionally tab elsewhere while
 * the submission is held, then release the rejection and check native focus.
 * The callbacks only observe pending/rejected state or release the response.
 */
export function assertRejectedSubmitFocus(options: {
  submit: Locator;
  pending: () => unknown;
  reject: () => unknown;
  settled: () => unknown;
  key?: 'Enter' | 'Space';
  correction?: Locator;
  move?: {keys: readonly ('Tab' | 'Shift+Tab')[]; focus: Locator};
}): Promise<void>;

/**
 * Measure an enabled recovery action and its visible feedback before scrolling.
 * Select the rendered feedback text itself, rather than a surrounding region.
 */
export function assertSubmitRecoveryReach(options: {
  action: Locator;
  feedback: Locator;
  minimum: number;
}): ReturnType<typeof assertInitialReach>;

/**
 * Activate an already focused submit control, hold and lose its response,
 * then verify immediate native focus, reachable recovery and visible feedback.
 * A deliberate move while pending must retain the user's focus and scroll.
 */
export function assertUncertainSubmitRecovery(options: {
  submit: Locator;
  pending: () => unknown;
  lose: () => unknown;
  settled: () => unknown;
  check: Locator;
  feedback: Locator;
  minimum: number;
  key?: 'Enter' | 'Space';
  move?: {keys: readonly ('Tab' | 'Shift+Tab')[]; focus: Locator};
}): Promise<void>;

export type PersistedEffectIdentity = string | number;

type PersistedEffectRecord<Value> = {id: PersistedEffectIdentity; value: Value};
type PersistedEffectAppend<Value> = {recordId: PersistedEffectIdentity; value: Value};
type PersistedEffectHistory<Value> = PersistedEffectAppend<Value> & {id: PersistedEffectIdentity};
type PersistedEffectReadback<RecordValue, HistoryValue> = {
  records: readonly PersistedEffectRecord<RecordValue>[];
  history: readonly PersistedEffectHistory<HistoryValue>[];
};
type PersistedEffectOutcome =
  | {kind: 'confirmed'}
  | {kind: 'rejected'; recover: () => unknown}
  | {kind: 'uncertain'; intermediate: 'committed' | 'unapplied'; recover: () => unknown};

/**
 * Compare a fresh authoritative record and history readback across a controlled
 * submission. Supply settled browser actions and the substantive history fields.
 */
export function assertPersistedEffects<RecordValue, HistoryValue>(options: {
  read: () => PersistedEffectReadback<RecordValue, HistoryValue> | Promise<PersistedEffectReadback<RecordValue, HistoryValue>>;
  target: PersistedEffectRecord<RecordValue>;
  append: readonly PersistedEffectAppend<HistoryValue>[];
  submit: () => unknown;
  outcome?: PersistedEffectOutcome;
}): Promise<void>;

type DateCorrectionFeedback =
  | {message: string; action?: Locator}
  | {message?: undefined; action: Locator};

/**
 * Fill an outside date, blur to commit the edit, then restore the exact
 * inclusive limit. Supply the localized correction message, a confirmation
 * that disables and re-enables, or both. Use settled drafts with valid siblings.
 */
export function assertBoundedDateCorrection(
  options: DateCorrectionFeedback & {
    field: Locator;
    boundary: 'min' | 'max';
    limit: string;
    outside: string;
  },
): Promise<void>;

/**
 * Check one settled confirmation checkpoint without scrolling. For a scrollable
 * confirmation, repeat after real input at each text and action checkpoint.
 */
export function assertConfirmationReach(options: {
  dialog: Locator;
  consequences?: readonly Locator[];
  /** A stable dialog descendant and the localized visible text for each record. */
  identity?: {cue: Locator; expected: string; alternative: string};
  actions?: readonly Locator[];
  focus?: Locator;
  minimum?: number;
}): Promise<void>;

/**
 * Measure a settled group of horizontal text labels in DOM order.
 * Set keepWords only for labels that must wrap between words.
 * Returns the number of rendered lines per label.
 */
export function assertTextLayout(
  labels: Locator,
  options: {maxLines: number; keepWords?: boolean},
): Promise<number[]>;

type ResponsiveDraftCheckpoint = {
  /** Wait for an observable layout state without acting, scrolling or restoring focus. */
  settle: () => unknown;
  focus: Locator;
  action: Locator;
  /** Require initial reach at this size, in CSS pixels. Omit for a click trial. */
  minimum?: number;
};

/** Resize one open editor through a different width and back to its starting viewport. */
export function assertResponsiveDraft(
  page: Page,
  options: {
    read: () => DraftSnapshot | Promise<DraftSnapshot>;
    initial: ResponsiveDraftCheckpoint;
    steps: ReadonlyArray<Partial<ResponsiveDraftCheckpoint> & {viewport: {width: number; height: number}}>;
    requiredRows?: Record<string, {id: string; fields: readonly string[]}>;
    /** Time in milliseconds for the action trial. Each layout wait sets its own limit. */
    timeout?: number;
  },
): Promise<void>;

/** Check the scope cue before activating the final download and parsing record IDs. */
export function assertExportScope(options: {
  page: Page;
  action: Locator;
  readIdentifiers: (download: Download) => readonly string[] | Promise<readonly string[]>;
  matching: readonly string[];
  hiddenInScope: readonly string[];
  outOfScope: readonly string[];
  /** Defaults to clicking the provided action. Supply a tap or key activation to exercise it directly. */
  activate?: (action: Locator, timeout: number) => Promise<void>;
  timeout?: number;
} & (
  | {scope: 'broader'; cue: Locator; exhaustive?: boolean}
  | {scope: 'filtered'; cue?: Locator; exhaustive?: true}
)): Promise<void>;

type RecordChoiceOption = {
  id: string;
  control: Locator;
  role: Parameters<Locator['getByRole']>[0];
  /** Scoped locator for the rendered distinction. May point to the whole label. */
  cue: Locator;
  context: string;
  /** Defaults to the control. Set for an associated label outside the control. */
  label?: Locator;
};

/** Check both choices before acting, then compare observed identity/value pairs after committing. */
export function assertRecordChoice<Value>(options: {
  primaryLabel: string;
  selected: RecordChoiceOption;
  alternative: RecordChoiceOption;
  expectedValue: Value;
  read: () => ReadonlyArray<{id: string; value: Value}> | Promise<ReadonlyArray<{id: string; value: Value}>>;
  submit: () => unknown;
  /** Assert the retained cue and focus after selection, before a separate submit. */
  verifySelected?: () => void | Promise<void>;
  /** Specify only after a deliberately rejected first submission. */
  retry?: () => unknown;
  /** Defaults to clicking the selected control. Supply a touch or keyboard path here. */
  select?: (control: Locator, timeout: number) => unknown;
  timeout?: number;
}): Promise<void>;

/** Read persisted source and dependent fields independently after a save. */
export function assertSavedDefaults<T extends object, Previous = unknown>(options: {
  source: {id: string | number; value: T; version?: string | number};
  readSource: () => Promise<{id: string | number; value: T; version?: string | number}>;
  consumerId?: PersistedEffectIdentity;
  readConsumer: () => Promise<{id?: PersistedEffectIdentity; sourceId: PersistedEffectIdentity; value: T}>;
  unchanged?: {
    expected: ReadonlyArray<PersistedEffectRecord<Previous>>;
    read: () => Promise<ReadonlyArray<PersistedEffectRecord<Previous>>>;
  };
  override?: Partial<T>;
}): Promise<void>;

export function checkDisclosureMotion(trigger: Locator, panel: Locator, options: {indicator: Locator | null; content?: Locator}): Promise<void>;
