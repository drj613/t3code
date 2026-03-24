import { Schema } from "effect";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas";
import { KeybindingRule, ResolvedKeybindingsConfig } from "./keybindings";
import { EditorId } from "./editor";
import { ProviderKind } from "./orchestration";

// ── Provider Composer Suggestion Catalog ────────────────────────────────────

export const ProviderComposerSuggestionKind = Schema.Literals(["command", "skill"]);
export type ProviderComposerSuggestionKind = typeof ProviderComposerSuggestionKind.Type;

export const ProviderComposerSuggestionSource = Schema.Literals(["project", "user", "system"]);
export type ProviderComposerSuggestionSource = typeof ProviderComposerSuggestionSource.Type;

export const ProviderComposerSuggestionTrigger = Schema.Literals(["/", "$"]);
export type ProviderComposerSuggestionTrigger = typeof ProviderComposerSuggestionTrigger.Type;

export const ProviderComposerSuggestion = Schema.Struct({
  provider: ProviderKind,
  kind: ProviderComposerSuggestionKind,
  trigger: ProviderComposerSuggestionTrigger,
  name: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  source: ProviderComposerSuggestionSource,
  sourcePath: Schema.String,
});
export type ProviderComposerSuggestion = typeof ProviderComposerSuggestion.Type;

export const ServerProviderSuggestionCatalog = Schema.Struct({
  provider: ProviderKind,
  entries: Schema.Array(ProviderComposerSuggestion),
});
export type ServerProviderSuggestionCatalog = typeof ServerProviderSuggestionCatalog.Type;

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

const ServerConfigIssues = Schema.Array(ServerConfigIssue);

export const ServerProviderStatusState = Schema.Literals(["ready", "warning", "error"]);
export type ServerProviderStatusState = typeof ServerProviderStatusState.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

export const ServerProviderStatus = Schema.Struct({
  provider: ProviderKind,
  status: ServerProviderStatusState,
  available: Schema.Boolean,
  authStatus: ServerProviderAuthStatus,
  checkedAt: IsoDateTime,
  message: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderStatus = typeof ServerProviderStatus.Type;

const ServerProviderStatuses = Schema.Array(ServerProviderStatus);

export const ServerConfig = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  keybindingsConfigPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  providers: ServerProviderStatuses,
  availableEditors: Schema.Array(EditorId),
  providerSuggestionCatalogs: Schema.optional(Schema.Array(ServerProviderSuggestionCatalog)),
});
export type ServerConfig = typeof ServerConfig.Type;

export const ServerUpsertKeybindingInput = KeybindingRule;
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  issues: ServerConfigIssues,
  providers: ServerProviderStatuses,
  providerSuggestionCatalogs: Schema.optional(Schema.Array(ServerProviderSuggestionCatalog)),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;
