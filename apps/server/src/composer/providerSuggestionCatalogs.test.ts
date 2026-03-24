import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  parseFrontmatter,
  commandNameFromRelPath,
  collectMarkdownFiles,
  deduplicateSuggestions,
  discoverClaudePluginCommands,
  getProviderSuggestionCatalogs,
} from "./providerSuggestionCatalogs";
import type { ProviderComposerSuggestion } from "@t3tools/contracts";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "psc-test-"));
}

function writeFile(dir: string, relPath: string, content: string): void {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

describe("parseFrontmatter", () => {
  it("extracts description and name from valid frontmatter", () => {
    const content = `---
description: Hello world
name: my-command
---
Body text here.`;
    expect(parseFrontmatter(content)).toEqual({
      description: "Hello world",
      name: "my-command",
    });
  });

  it("returns {} when no opening ---", () => {
    expect(parseFrontmatter("Just plain text")).toEqual({});
  });

  it("returns {} when opening --- but no closing ---", () => {
    const content = `---
description: Oops no closing delimiter
This is body text`;
    expect(parseFrontmatter(content)).toEqual({});
  });

  it("strips surrounding quotes from values", () => {
    const content = `---
description: "Quoted description"
name: 'single-quoted'
---`;
    expect(parseFrontmatter(content)).toEqual({
      description: "Quoted description",
      name: "single-quoted",
    });
  });

  it("handles CRLF line endings", () => {
    const content = "---\r\ndescription: Windows file\r\nname: win\r\n---\r\nBody";
    expect(parseFrontmatter(content)).toEqual({
      description: "Windows file",
      name: "win",
    });
  });

  it("ignores empty values", () => {
    const content = `---
description:
name: valid
---`;
    expect(parseFrontmatter(content)).toEqual({ name: "valid" });
  });

  it("handles leading whitespace before opening ---", () => {
    const content = `  ---
description: Indented
---`;
    expect(parseFrontmatter(content)).toEqual({ description: "Indented" });
  });
});

describe("commandNameFromRelPath", () => {
  it("strips .md extension", () => {
    expect(commandNameFromRelPath("review.md")).toBe("review");
  });

  it("converts path separators to colons", () => {
    expect(commandNameFromRelPath(path.join("git", "fixup.md"))).toBe("git:fixup");
  });

  it("handles deeply nested paths", () => {
    expect(commandNameFromRelPath(path.join("a", "b", "c.md"))).toBe("a:b:c");
  });
});

describe("collectMarkdownFiles", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("collects .md files from root directory", () => {
    writeFile(tmpDir, "a.md", "# A");
    writeFile(tmpDir, "b.md", "# B");
    writeFile(tmpDir, "c.txt", "ignored");

    const results = collectMarkdownFiles(tmpDir, tmpDir);
    expect(results.sort()).toEqual(["a.md", "b.md"]);
  });

  it("collects .md files recursively from subdirectories", () => {
    writeFile(tmpDir, "top.md", "");
    writeFile(tmpDir, "sub/nested.md", "");

    const results = collectMarkdownFiles(tmpDir, tmpDir);
    expect(results.sort()).toEqual([path.join("sub", "nested.md"), "top.md"]);
  });

  it("returns empty array for non-existent directory", () => {
    expect(collectMarkdownFiles("/nonexistent-dir-xyz", "/nonexistent-dir-xyz")).toEqual([]);
  });

  it("respects max depth limit", () => {
    // Create a directory tree 12 levels deep
    let dirPath = tmpDir;
    for (let i = 0; i < 12; i++) {
      dirPath = path.join(dirPath, `d${i}`);
      fs.mkdirSync(dirPath);
    }
    writeFile(dirPath, "deep.md", "# Deep");

    // Default MAX_TRAVERSAL_DEPTH is 10, so 12 levels deep should be unreachable
    const results = collectMarkdownFiles(tmpDir, tmpDir);
    expect(results).toEqual([]);
  });
});

describe("deduplicateSuggestions", () => {
  const baseSuggestion: ProviderComposerSuggestion = {
    provider: "claudeAgent",
    kind: "command",
    trigger: "/",
    name: "test",
    label: "/test",
    source: "user",
    sourcePath: "/path/to/test.md",
  };

  it("keeps project over user for same name", () => {
    const result = deduplicateSuggestions([
      { ...baseSuggestion, source: "user", sourcePath: "/user/test.md" },
      { ...baseSuggestion, source: "project", sourcePath: "/project/test.md" },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.source).toBe("project");
  });

  it("keeps user over system for same name", () => {
    const result = deduplicateSuggestions([
      { ...baseSuggestion, source: "system", sourcePath: "/system/test.md" },
      { ...baseSuggestion, source: "user", sourcePath: "/user/test.md" },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.source).toBe("user");
  });

  it("keeps distinct names as separate entries", () => {
    const result = deduplicateSuggestions([
      { ...baseSuggestion, name: "alpha", label: "/alpha" },
      { ...baseSuggestion, name: "beta", label: "/beta" },
    ]);
    expect(result).toHaveLength(2);
  });

  it("sorts by source precedence then name", () => {
    const result = deduplicateSuggestions([
      { ...baseSuggestion, name: "z-user", label: "/z-user", source: "user" },
      { ...baseSuggestion, name: "a-system", label: "/a-system", source: "system" },
      { ...baseSuggestion, name: "b-project", label: "/b-project", source: "project" },
    ]);
    expect(result.map((s) => s.name)).toEqual(["b-project", "z-user", "a-system"]);
  });
});

describe("getProviderSuggestionCatalogs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("discovers Claude commands from project .claude/commands", () => {
    writeFile(
      tmpDir,
      ".claude/commands/review.md",
      "---\ndescription: Code review\n---\nReview changes.",
    );

    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    const claude = catalogs.find((c) => c.provider === "claudeAgent");
    expect(claude).toBeDefined();
    // Filter to project-scoped entries only (user/plugin entries also appear)
    const projectEntries = claude!.entries.filter((e) => e.source === "project");
    expect(projectEntries).toHaveLength(1);
    expect(projectEntries[0]!.name).toBe("review");
    expect(projectEntries[0]!.description).toBe("Code review");
    expect(projectEntries[0]!.source).toBe("project");
  });

  it("discovers Codex skills from project .codex/skills", () => {
    writeFile(
      tmpDir,
      ".codex/skills/my-skill/SKILL.md",
      "---\nname: my-skill\ndescription: A test skill\n---\nSkill content.",
    );

    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    const codex = catalogs.find((c) => c.provider === "codex");
    expect(codex).toBeDefined();
    expect(codex!.entries.some((e) => e.name === "my-skill")).toBe(true);
  });

  it("returns empty catalogs when no commands or skills exist", () => {
    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    // May still pick up user-level commands — filter to project only
    const projectEntries = catalogs.flatMap((c) =>
      c.entries.filter((e) => e.source === "project"),
    );
    expect(projectEntries).toHaveLength(0);
  });

  it("skips directories without SKILL.md for Codex skills", () => {
    fs.mkdirSync(path.join(tmpDir, ".codex", "skills", "no-skill-md"), { recursive: true });
    writeFile(tmpDir, ".codex/skills/no-skill-md/README.md", "Not a skill");

    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    const codex = catalogs.find((c) => c.provider === "codex");
    const projectSkills = codex?.entries.filter((e) => e.source === "project") ?? [];
    expect(projectSkills).toHaveLength(0);
  });

  it("uses fallback description for Claude commands without frontmatter", () => {
    writeFile(tmpDir, ".claude/commands/bare.md", "No frontmatter here.");

    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    const claude = catalogs.find((c) => c.provider === "claudeAgent");
    const bare = claude?.entries.find((e) => e.name === "bare");
    expect(bare?.description).toBe("Claude slash command");
  });

  it("converts nested command paths to colon-separated names", () => {
    writeFile(tmpDir, ".claude/commands/git/fixup.md", "---\ndescription: Fixup commit\n---");

    const catalogs = getProviderSuggestionCatalogs({ cwd: tmpDir });
    const claude = catalogs.find((c) => c.provider === "claudeAgent");
    const fixup = claude?.entries.find((e) => e.name === "git:fixup");
    expect(fixup).toBeDefined();
    expect(fixup!.label).toBe("/git:fixup");
  });
});

describe("discoverClaudePluginCommands", () => {
  let tmpDir: string;
  let origHome: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    origHome = os.homedir();
    // Mock homedir to use our tmpDir
    Object.defineProperty(os, "homedir", { value: () => tmpDir, writable: true });
  });

  afterEach(() => {
    Object.defineProperty(os, "homedir", { value: () => origHome, writable: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("discovers commands from installed plugins", () => {
    const pluginDir = path.join(tmpDir, "plugin-cache", "my-plugin", "1.0.0");
    writeFile(
      pluginDir,
      "commands/do-thing.md",
      "---\ndescription: Does the thing\n---",
    );

    const manifest = {
      version: 2,
      plugins: {
        "my-plugin@marketplace": [{ installPath: pluginDir }],
      },
    };
    writeFile(
      tmpDir,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify(manifest),
    );

    const results = discoverClaudePluginCommands();
    expect(results).toHaveLength(1);
    expect(results[0]!.name).toBe("my-plugin:do-thing");
    expect(results[0]!.label).toBe("/my-plugin:do-thing");
    expect(results[0]!.description).toBe("Does the thing");
    expect(results[0]!.source).toBe("user");
  });

  it("returns empty when manifest is missing", () => {
    expect(discoverClaudePluginCommands()).toEqual([]);
  });

  it("returns empty when manifest has invalid JSON", () => {
    writeFile(tmpDir, ".claude/plugins/installed_plugins.json", "not json{{{");
    expect(discoverClaudePluginCommands()).toEqual([]);
  });

  it("skips plugin entries with missing installPath", () => {
    const manifest = {
      version: 2,
      plugins: {
        "bad-plugin@marketplace": [{}],
      },
    };
    writeFile(
      tmpDir,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify(manifest),
    );

    expect(discoverClaudePluginCommands()).toEqual([]);
  });

  it("skips non-array plugin entries", () => {
    const manifest = {
      version: 2,
      plugins: {
        "bad@marketplace": "not-an-array",
      },
    };
    writeFile(
      tmpDir,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify(manifest),
    );

    expect(discoverClaudePluginCommands()).toEqual([]);
  });

  it("handles empty string plugin name from @-split", () => {
    const pluginDir = path.join(tmpDir, "plugin-cache", "scoped", "1.0.0");
    writeFile(pluginDir, "commands/cmd.md", "---\ndescription: Test\n---");

    const manifest = {
      version: 2,
      plugins: {
        "@scoped/pkg@marketplace": [{ installPath: pluginDir }],
      },
    };
    writeFile(
      tmpDir,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify(manifest),
    );

    const results = discoverClaudePluginCommands();
    // With || fallback, empty string from split falls back to full qualified name
    expect(results).toHaveLength(1);
    expect(results[0]!.name).toBe("@scoped/pkg@marketplace:cmd");
  });
});
