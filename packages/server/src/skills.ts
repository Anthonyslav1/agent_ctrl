import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AgentProviderType, SkillDefinition, SkillSourceKind } from "@acs/shared";
import { now } from "./utils.js";

const MAX_DEPTH = 4;
const MAX_SKILL_BYTES = 64 * 1024;

export async function discoverSkills(input: {
  cwd: string;
  configuredRoots?: string[];
  existing?: SkillDefinition[];
}): Promise<SkillDefinition[]> {
  const roots = uniqueStrings([
    resolve(input.cwd, ".claude", "skills", "gstack"),
    ...defaultUserSkillRoots(),
    ...(input.configuredRoots ?? []),
  ]).filter((root) => existsSync(root));
  const discovered: SkillDefinition[] = [];

  for (const root of roots) {
    discovered.push(...(await discoverRoot(root, classifyRoot(input.cwd, root))));
  }

  const existingById = new Map((input.existing ?? []).map((skill) => [skill.id, skill]));
  return discovered
    .map((skill) => {
      const existing = existingById.get(skill.id);
      return existing
        ? {
            ...skill,
            enabled: existing.enabled,
            createdAt: existing.createdAt,
          }
        : skill;
    })
    .sort((left, right) => left.title.localeCompare(right.title));
}

async function discoverRoot(root: string, sourceKind: SkillSourceKind): Promise<SkillDefinition[]> {
  const skillPaths = await findSkillFiles(root);
  const timestamp = now();
  const skills: SkillDefinition[] = [];

  for (const path of skillPaths) {
    const text = await readFile(path, "utf8");
    const content = text.slice(0, MAX_SKILL_BYTES);
    const name = readFrontmatterValue(content, "name") ?? basename(resolve(path, ".."));
    const title = titleFromName(name);
    const description = readFrontmatterValue(content, "description") ?? readFirstParagraph(content) ?? "No description provided.";

    skills.push({
      id: `${sourceKind}:${root}:${name}`,
      name,
      title,
      description: description.replace(/\s+/g, " ").trim(),
      sourceKind,
      sourceRoot: root,
      path,
      hostCompatibility: inferHostCompatibility(path, root),
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  return skills;
}

async function findSkillFiles(root: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) {
      return;
    }

    let entries: Array<{ isFile(): boolean; isDirectory(): boolean; name: string }>;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    if (entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
      results.push(join(directory, "SKILL.md"));
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || shouldSkipDirectory(entry.name)) {
        continue;
      }

      const child = join(directory, entry.name);
      const childStat = await stat(child).catch(() => undefined);
      if (childStat?.isDirectory()) {
        await walk(child, depth + 1);
      }
    }
  }

  await walk(root, 0);
  return results;
}

function readFrontmatterValue(content: string, key: string): string | undefined {
  const match = content.match(new RegExp(`^---\\s*\\r?\\n([\\s\\S]*?)\\r?\\n---`, "m"));
  if (!match) {
    return undefined;
  }

  const line = match[1]
    .split(/\r?\n/)
    .find((candidate) => candidate.trim().toLowerCase().startsWith(`${key.toLowerCase()}:`));
  if (!line) {
    return undefined;
  }

  return line.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/g, "");
}

function readFirstParagraph(content: string): string | undefined {
  const withoutFrontmatter = content.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/, "");
  const paragraph = withoutFrontmatter
    .split(/\r?\n\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0 && !part.startsWith("#"));
  return paragraph?.replace(/\r?\n/g, " ");
}

function inferHostCompatibility(path: string, root: string): AgentProviderType[] {
  const normalized = `${root}\\${path}`.toLowerCase();
  if (normalized.includes(".agents") || normalized.includes(".codex")) {
    return ["codex"];
  }
  if (normalized.includes(".claude")) {
    return ["claude", "codex", "ollama"];
  }

  return ["claude", "codex", "antigravity", "ollama"];
}

function classifyRoot(cwd: string, root: string): SkillSourceKind {
  const normalizedRoot = resolve(root).toLowerCase();
  if (normalizedRoot.startsWith(resolve(cwd).toLowerCase())) {
    return "repo";
  }

  return "global";
}

function defaultUserSkillRoots(): string[] {
  const home = homedir();
  return [join(home, ".codex", "skills"), join(home, ".claude", "skills", "gstack")];
}

function shouldSkipDirectory(name: string): boolean {
  return name === "node_modules" || name === ".git" || name === "test" || name === "tests" || name === "dist";
}

function titleFromName(name: string): string {
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}
