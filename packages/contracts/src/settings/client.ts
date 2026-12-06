import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ModelSelection } from "../orchestration.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
export const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
export const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const SidebarAutoSettleAfterDays = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    maximum: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  }),
);
export type SidebarAutoSettleAfterDays = typeof SidebarAutoSettleAfterDays.Type;
export const DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS: SidebarAutoSettleAfterDays = 3;
export const MIN_GLASS_OPACITY = 40;
export const MAX_GLASS_OPACITY = 100;
export const GlassOpacity = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_GLASS_OPACITY,
    maximum: MAX_GLASS_OPACITY,
  }),
);
export type GlassOpacity = typeof GlassOpacity.Type;
export const DEFAULT_GLASS_OPACITY: GlassOpacity = 80;

export const MIN_SOUND_CUE_VOLUME = 0;
export const MAX_SOUND_CUE_VOLUME = 100;
export const SoundCueVolume = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SOUND_CUE_VOLUME,
    maximum: MAX_SOUND_CUE_VOLUME,
  }),
);
export type SoundCueVolume = typeof SoundCueVolume.Type;
export const DEFAULT_SOUND_CUE_VOLUME: SoundCueVolume = 100;
export const DEFAULT_TASK_COMPLETION_SOUND_VOLUME: SoundCueVolume = 75;
export const TaskCompletionSoundWhen = Schema.Literals(["always", "background"]);
export type TaskCompletionSoundWhen = typeof TaskCompletionSoundWhen.Type;
export const DEFAULT_TASK_COMPLETION_SOUND_WHEN: TaskCompletionSoundWhen = "always";
export const EnvironmentIdentificationMode = Schema.Literals(["artwork", "pill", "none"]);
export type EnvironmentIdentificationMode = typeof EnvironmentIdentificationMode.Type;
export const DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE: EnvironmentIdentificationMode = "artwork";

export const ClientSettingsSchema = Schema.Struct({
  // Master switch for the Agent Stack feature (named autonomous VM agents shown
  // in their own sidebar section below the orchestrator). On by default; turning
  // it off hides the entire surface without deleting any agents.
  agentStackEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Native agent alerts are opt-in per client. Durable in-app alerts remain
  // available when this is off; this controls only operating-system delivery.
  agentDesktopNotificationsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * After an agent replies, the composer drafts the person's likely next
   * message in their own voice as ghost text that Tab accepts. Off means no
   * draft is ever requested, so no utility-model calls are made for it.
   */
  followUpSuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Answers to an agent's questions carry a short note asking it to decide
   * minor things itself and ask only when it truly needs the person.
   */
  askFewerQuestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoSendVoiceTranscription: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  voiceTranscriptionCorrectionEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  voiceTranscriptionCorrectionModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  environmentIdentificationMode: EnvironmentIdentificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE)),
  ),
  glassOpacity: GlassOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GLASS_OPACITY)),
  ),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // Whether desktop voice capture mutes the machine's output while the user is
  // speaking. Shared by push-to-talk and Orchestrator listening; output is
  // restored while the Orchestrator speaks. The persisted name stays stable.
  pushToTalkMutesSystemAudio: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sidebarAutoSettleAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)),
  ),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  sidebarV2Enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Whether `sidebarV2Enabled` reflects an explicit choice in Settings → Beta.
  // Client settings persist as a whole blob, so every user who has ever touched
  // any setting already has `sidebarV2Enabled: false` stored — without this bit
  // there is no way to tell that apart from "left alone", and a channel-derived
  // default could never reach them.
  sidebarV2ConfiguredByUser: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showResumeThreadsOnStartup: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // The synthesized cue tones: the voice orchestrator's state cues and the
  // push-to-talk recording-start blip. One switch for both, because to the
  // user they are one vocabulary. Per-device deliberately — how loud a cue
  // should be depends on the machine it plays from.
  soundCues: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  soundCueVolume: SoundCueVolume.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SOUND_CUE_VOLUME)),
  ),
  // Gentle chime when a thread finishes a turn. Per-device so each machine can
  // mute or tune its own completion alert independently of voice cues.
  taskCompletionSound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  taskCompletionSoundVolume: SoundCueVolume.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TASK_COMPLETION_SOUND_VOLUME)),
  ),
  taskCompletionSoundWhen: TaskCompletionSoundWhen.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TASK_COMPLETION_SOUND_WHEN)),
  ),
  // Agent calls sound like phone calls: the voice comes down a band-limited
  // line, and the agent's desk (typing, clicks) plays behind it while it
  // works. Per-device like the cues, because it is about how this device
  // plays the call.
  callPhoneLine: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

export const ClientSettingsPatch = Schema.Struct({
  agentStackEnabled: Schema.optionalKey(Schema.Boolean),
  agentDesktopNotificationsEnabled: Schema.optionalKey(Schema.Boolean),
  autoOpenPlanSidebar: Schema.optionalKey(Schema.Boolean),
  askFewerQuestions: Schema.optionalKey(Schema.Boolean),
  followUpSuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
  autoSendVoiceTranscription: Schema.optionalKey(Schema.Boolean),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  environmentIdentificationMode: Schema.optionalKey(EnvironmentIdentificationMode),
  glassOpacity: Schema.optionalKey(GlassOpacity),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  pushToTalkMutesSystemAudio: Schema.optionalKey(Schema.Boolean),
  voiceTranscriptionCorrectionEnabled: Schema.optionalKey(Schema.Boolean),
  // This client setting is replaced atomically, not deep-merged. Requiring the
  // complete selection keeps persisted client state from losing its provider
  // or model when a patch is spread into the current settings object.
  voiceTranscriptionCorrectionModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  sidebarV2Enabled: Schema.optionalKey(Schema.Boolean),
  sidebarV2ConfiguredByUser: Schema.optionalKey(Schema.Boolean),
  showResumeThreadsOnStartup: Schema.optionalKey(Schema.Boolean),
  soundCues: Schema.optionalKey(Schema.Boolean),
  soundCueVolume: Schema.optionalKey(SoundCueVolume),
  taskCompletionSound: Schema.optionalKey(Schema.Boolean),
  taskCompletionSoundVolume: Schema.optionalKey(SoundCueVolume),
  taskCompletionSoundWhen: Schema.optionalKey(TaskCompletionSoundWhen),
  callPhoneLine: Schema.optionalKey(Schema.Boolean),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  wordWrap: Schema.optionalKey(Schema.Boolean),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
