/**
 * Provider Suggestion Catalog Discovery
 *
 * Discovers Claude slash commands and Codex skills from project and user
 * directories, parses their frontmatter metadata, deduplicates by precedence
 * (project > user > system), and returns schema-shaped catalogs for inclusion
 * in ServerConfig.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type {
  ProviderComposerSuggestion,
  ServerProviderSuggestionCatalog,
} from "@t3tools/contracts";
import type { ProviderStartOptions } from "@t3tools/contracts";

const MAX_TRAVERSAL_DEPTH = 10;

// ── Logger ──────────────────────────────────────────────────────────────────

function warn(message: string, err?: unknown): void {
  const suffix = err instanceof Error ? `: ${err.message}` : "";
  console.warn(`[providerSuggestionCatalogs] ${message}${suffix}`);
}

// ── Frontmatter parser ──────────────────────────────────────────────────────

export interface FrontmatterResult {
  description?: string;
  name?: string;
}

/**
 * Minimal YAML-ish frontmatter parser.  Only extracts `description` and
 * `name` string fields from a leading `---`…`---` block.  Does not depend on
 * any YAML library so there are no extra dependencies.
 */
export function parseFrontmatter(content: string): FrontmatterResult {
  const trimmed = content.replace(/\r\n/g, "\n").trimStart();
  if (!trimmed.startsWith("---")) {
    return {};
  }
  const rest = trimmed.slice(3);
  const end = rest.indexOf("\n---");
  if (end === -1) return {};

  const block = rest.slice(0, end);
  const result: FrontmatterResult = {};
  for (const line of block.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (key === "description" && value) {
      result.description = value;
    } else if (key === "name" && value) {
      result.name = value;
    }
  }
  return result;
}

// ── File utilities ──────────────────────────────────────────────────────────

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT";
}

function safeReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (!isEnoent(err)) warn(`Failed to read ${filePath}`, err);
    return null;
  }
}

function safeReaddir(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath);
  } catch (err) {
    if (!isEnoent(err)) warn(`Failed to list ${dirPath}`, err);
    return [];
  }
}

function safeStat(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (err) {
    if (!isEnoent(err)) warn(`Failed to stat ${p}`, err);
    return null;
  }
}

// ── Claude command discovery ────────────────────────────────────────────────

/**
 * Recursively collects all `.md` files under `root`, returning their paths
 * relative to `root`.  Bounded by `MAX_TRAVERSAL_DEPTH` to prevent symlink
 * loops from causing infinite recursion.
 */
export function collectMarkdownFiles(
  dir: string,
  root: string,
  results: string[] = [],
  depth: number = 0,
): string[] {
  if (depth >= MAX_TRAVERSAL_DEPTH) return results;
  const entries = safeReaddir(dir);
  for (const entry of entries) {
    const full = path.join(dir, entry);
    const stat = safeStat(full);
    if (!stat) continue;
    if (stat.isDirectory()) {
      collectMarkdownFiles(full, root, results, depth + 1);
    } else if (stat.isFile() && entry.endsWith(".md")) {
      results.push(path.relative(root, full));
    }
  }
  return results;
}

/**
 * Convert a relative markdown path to a command name.
 *   `plannotator-review.md`   => `plannotator-review`
 *   `git/fixup.md`            => `git:fixup`
 */
export function commandNameFromRelPath(relPath: string): string {
  const withoutExt = relPath.replace(/\.md$/i, "");
  return withoutExt.split(path.sep).join(":");
}

function discoverClaudeCommandsFromRoot(
  root: string,
  source: "project" | "user",
): ProviderComposerSuggestion[] {
  if (!safeStat(root)?.isDirectory()) return [];

  const relPaths = collectMarkdownFiles(root, root);
  const suggestions: ProviderComposerSuggestion[] = [];

  for (const relPath of relPaths) {
    const fullPath = path.join(root, relPath);
    const content = safeReadFile(fullPath);
    const fm = content !== null ? parseFrontmatter(content) : {};
    const name = commandNameFromRelPath(relPath);

    suggestions.push({
      provider: "claudeAgent",
      kind: "command",
      trigger: "/",
      name,
      label: `/${name}`,
      description: fm.description ?? "Claude slash command",
      source,
      sourcePath: fullPath,
    });
  }

  return suggestions;
}

// ── Claude plugin command discovery ─────────────────────────────────────────

interface InstalledPluginsManifest {
  version: number;
  plugins: Record<string, Array<{ installPath: string }>>;
}

function safeReadJson<T>(filePath: string): T | null {
  const content = safeReadFile(filePath);
  if (content === null) return null;
  try {
    return JSON.parse(content) as T;
  } catch (err) {
    warn(`Failed to parse JSON from ${filePath}`, err);
    return null;
  }
}

/**
 * Discover slash commands from installed Claude Code plugins.
 *
 * Reads `~/.claude/plugins/installed_plugins.json` to find installed plugins,
 * then scans each plugin's `commands/` directory.  Command names are namespaced
 * as `<plugin>:<command>` (e.g. `beads:stats`, `enovis-trello:search`).
 */
export function discoverClaudePluginCommands(): ProviderComposerSuggestion[] {
  const manifestPath = path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json");
  const manifest = safeReadJson<InstalledPluginsManifest>(manifestPath);
  if (
    !manifest?.plugins ||
    typeof manifest.plugins !== "object" ||
    Array.isArray(manifest.plugins)
  ) {
    return [];
  }

  const suggestions: ProviderComposerSuggestion[] = [];

  for (const [qualifiedName, installs] of Object.entries(manifest.plugins)) {
    if (!Array.isArray(installs) || installs.length === 0) continue;
    const installPath = installs[0]?.installPath;
    if (!installPath || typeof installPath !== "string") continue;
    const pluginName = qualifiedName.split("@")[0] || qualifiedName;

    const commandsDir = path.join(installPath, "commands");
    if (!safeStat(commandsDir)?.isDirectory()) continue;

    const relPaths = collectMarkdownFiles(commandsDir, commandsDir);
    for (const relPath of relPaths) {
      const fullPath = path.join(commandsDir, relPath);
      const content = safeReadFile(fullPath);
      const fm = content !== null ? parseFrontmatter(content) : {};
      const baseName = commandNameFromRelPath(relPath);
      const name = `${pluginName}:${baseName}`;

      suggestions.push({
        provider: "claudeAgent",
        kind: "command",
        trigger: "/",
        name,
        label: `/${name}`,
        description: fm.description ?? "Claude slash command",
        source: "user",
        sourcePath: fullPath,
      });
    }
  }

  return suggestions;
}

// ── Codex skill discovery ───────────────────────────────────────────────────

/**
 * A skill directory is valid if it directly contains a `SKILL.md` file.
 */
function discoverCodexSkillsFromRoot(
  skillsDir: string,
  source: "project" | "user" | "system",
): ProviderComposerSuggestion[] {
  if (!safeStat(skillsDir)?.isDirectory()) return [];

  const suggestions: ProviderComposerSuggestion[] = [];
  const entries = safeReaddir(skillsDir);

  for (const entry of entries) {
    // Skip .system — that is handled separately as "system" source
    if (source !== "system" && entry === ".system") continue;

    const skillDir = path.join(skillsDir, entry);
    if (!safeStat(skillDir)?.isDirectory()) continue;

    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!safeStat(skillMdPath)?.isFile()) continue;

    const content = safeReadFile(skillMdPath);
    const fm = content !== null ? parseFrontmatter(content) : {};
    const name = fm.name ?? entry;

    suggestions.push({
      provider: "codex",
      kind: "skill",
      trigger: "$",
      name,
      label: `$${name}`,
      description: fm.description,
      source,
      sourcePath: skillMdPath,
    });
  }

  return suggestions;
}

function discoverCodexSystemSkillsFromHome(
  codexHome: string,
): ProviderComposerSuggestion[] {
  const systemDir = path.join(codexHome, "skills", ".system");
  if (!safeStat(systemDir)?.isDirectory()) return [];

  const entries = safeReaddir(systemDir);
  const suggestions: ProviderComposerSuggestion[] = [];

  for (const entry of entries) {
    const skillDir = path.join(systemDir, entry);
    if (!safeStat(skillDir)?.isDirectory()) continue;

    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!safeStat(skillMdPath)?.isFile()) continue;

    const content = safeReadFile(skillMdPath);
    const fm = content !== null ? parseFrontmatter(content) : {};
    const name = fm.name ?? entry;

    suggestions.push({
      provider: "codex",
      kind: "skill",
      trigger: "$",
      name,
      label: `$${name}`,
      description: fm.description,
      source: "system",
      sourcePath: skillMdPath,
    });
  }

  return suggestions;
}

// ── Deduplication ───────────────────────────────────────────────────────────

const SOURCE_PRECEDENCE: Record<ProviderComposerSuggestion["source"], number> = {
  project: 0,
  user: 1,
  system: 2,
};

/**
 * Deduplicate a list of suggestions keeping the highest-precedence entry for
 * each unique (provider, trigger, name) triple.
 */
export function deduplicateSuggestions(
  suggestions: ProviderComposerSuggestion[],
): ProviderComposerSuggestion[] {
  const map = new Map<string, ProviderComposerSuggestion>();
  for (const s of suggestions) {
    const key = `${s.provider}:${s.trigger}:${s.name}`;
    const existing = map.get(key);
    if (
      existing === undefined ||
      SOURCE_PRECEDENCE[s.source] < SOURCE_PRECEDENCE[existing.source]
    ) {
      map.set(key, s);
    }
  }
  return [...map.values()].sort((a, b) => {
    const pd = SOURCE_PRECEDENCE[a.source] - SOURCE_PRECEDENCE[b.source];
    if (pd !== 0) return pd;
    return a.name.localeCompare(b.name);
  });
}

// ── Codex home resolution ───────────────────────────────────────────────────

function resolveCodexHome(
  providerOptions?: ProviderStartOptions | undefined,
): string {
  const fromOptions = providerOptions?.codex?.homePath;
  if (fromOptions) return fromOptions;
  const fromEnv = process.env["CODEX_HOME"];
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".codex");
}

// ── Public API ──────────────────────────────────────────────────────────────

export interface GetProviderSuggestionCatalogsInput {
  cwd: string;
  providerOptions?: ProviderStartOptions | undefined;
}

/**
 * Synchronously discover provider suggestion catalogs for all supported
 * providers.  Returns one catalog per provider that has at least one
 * discovered entry.
 *
 * This is intentionally synchronous and side-effect-free beyond filesystem
 * reads so it is easy to call from wsServer's sync request handler.
 *
 * Catalogs are computed at server startup and on explicit config refresh.
 * Changes to command/skill files require a server restart to take effect.
 */
export function getProviderSuggestionCatalogs(
  input: GetProviderSuggestionCatalogsInput,
): ServerProviderSuggestionCatalog[] {
  const { cwd, providerOptions } = input;

  // ── Claude commands ──────────────────────────────────────────────────────
  const projectClaudeRoot = path.join(cwd, ".claude", "commands");
  const userClaudeRoot = path.join(os.homedir(), ".claude", "commands");

  const claudeSuggestions = deduplicateSuggestions([
    ...discoverClaudeCommandsFromRoot(projectClaudeRoot, "project"),
    ...discoverClaudeCommandsFromRoot(userClaudeRoot, "user"),
    ...discoverClaudePluginCommands(),
  ]);

  // ── Codex skills ─────────────────────────────────────────────────────────
  const codexHome = resolveCodexHome(providerOptions);
  const projectCodexSkillsRoot = path.join(cwd, ".codex", "skills");
  const userCodexSkillsRoot = path.join(codexHome, "skills");

  const codexSuggestions = deduplicateSuggestions([
    ...discoverCodexSkillsFromRoot(projectCodexSkillsRoot, "project"),
    ...discoverCodexSkillsFromRoot(userCodexSkillsRoot, "user"),
    ...discoverCodexSystemSkillsFromHome(codexHome),
  ]);

  const catalogs: ServerProviderSuggestionCatalog[] = [];

  if (claudeSuggestions.length > 0) {
    catalogs.push({ provider: "claudeAgent", entries: claudeSuggestions });
  }

  if (codexSuggestions.length > 0) {
    catalogs.push({ provider: "codex", entries: codexSuggestions });
  }

  return catalogs;
}
