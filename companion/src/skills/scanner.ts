import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DiscoveredSkill {
  uid: string; // stable deterministic key from source + relative path
  source: string;
  name: string;
  trigger: string;
  description: string;
  filePath: string;
  optIn: boolean;
}

export interface ScanOptions {
  homeDir?: string;
  customDirs?: string[];
  maxFileBytes?: number;
  maxFilesPerRoot?: number;
}

interface ScanRoot {
  source: string;
  dir: string;
  kind: "skill-dirs" | "command-files" | "recursive-skills";
}

const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_FILES_PER_ROOT = 300;

/**
 * Parses YAML-like frontmatter (`--- ... ---`) safely without executing anything.
 * Supports single-line and simple folded/multiline `description:` blocks.
 */
export function parseFrontmatter(content: string): { name?: string; description?: string } {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {};
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) return {};
  const block = normalized.slice(4, endIdx);
  const lines = block.split("\n");

  const result: { name?: string; description?: string } = {};
  let currentKey: "name" | "description" | null = null;
  const descParts: string[] = [];

  const stripQuotes = (s: string): string => {
    const trimmed = s.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };

  for (const line of lines) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (keyMatch && !line.startsWith(" ") && !line.startsWith("\t")) {
      const key = keyMatch[1]!.toLowerCase();
      const val = keyMatch[2]!.trim();
      if (key === "name") {
        result.name = stripQuotes(val);
        currentKey = "name";
      } else if (key === "description") {
        currentKey = "description";
        if (val && val !== "|" && val !== ">" && val !== "|-" && val !== ">-") {
          descParts.push(stripQuotes(val));
        }
      } else {
        currentKey = null;
      }
      continue;
    }
    if (currentKey === "description" && (line.startsWith(" ") || line.startsWith("\t"))) {
      const piece = line.trim();
      if (piece) descParts.push(piece);
    }
  }

  if (descParts.length > 0) {
    result.description = descParts.join(" ").replace(/\s+/g, " ").trim();
  }
  return result;
}

function detectOptIn(text: string): boolean {
  return /\bEXPLICIT\s+OPT-IN\b|仅当用户明确|显式授权|严格按需调用/i.test(text);
}

function readSmallTextFile(filePath: string, maxBytes: number): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function buildOneLineSummary(rawDesc: string | undefined, fallbackBody: string): string {
  const src = (rawDesc && rawDesc.trim()) || fallbackBody;
  const cleaned = src
    .replace(/^---[\s\S]*?---\s*/, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function walkLimited(
  rootDir: string,
  maxDepth: number,
  maxFiles: number,
  predicate: (fileName: string, fullPath: string) => boolean,
): string[] {
  const found: string[] = [];
  if (!fs.existsSync(rootDir)) return found;

  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(fs.realpathSync(rootDir).toLowerCase());
  } catch {
    visitedRealDirs.add(path.resolve(rootDir).toLowerCase());
  }

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && found.length < maxFiles) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (found.length >= maxFiles) break;
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = path.join(cur.dir, ent.name);

      let isFile = ent.isFile();
      let isDir = ent.isDirectory();
      // Safely follow Windows directory junctions & symlinks (used by skills managers / npx skills)
      if (!isFile && !isDir && ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          isFile = st.isFile();
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }

      if (isFile) {
        if (predicate(ent.name, full)) found.push(full);
      } else if (isDir && cur.depth < maxDepth) {
        let realKey = path.resolve(full).toLowerCase();
        try {
          realKey = fs.realpathSync(full).toLowerCase();
        } catch {
          // ignore
        }
        if (!visitedRealDirs.has(realKey)) {
          visitedRealDirs.add(realKey);
          stack.push({ dir: full, depth: cur.depth + 1 });
        }
      }
    }
  }
  return found;
}

export function getDefaultScanRoots(homeDir = os.homedir()): ScanRoot[] {
  const roots: ScanRoot[] = [
    { source: "agents", dir: path.join(homeDir, ".agents", "skills"), kind: "recursive-skills" },
    { source: "codex", dir: path.join(homeDir, ".codex", "skills"), kind: "recursive-skills" },
    { source: "claude-skills", dir: path.join(homeDir, ".claude", "skills"), kind: "recursive-skills" },
    { source: "claude-commands", dir: path.join(homeDir, ".claude", "commands"), kind: "command-files" },
    { source: "pi", dir: path.join(homeDir, ".pi"), kind: "recursive-skills" },
    {
      source: "agy-builtin",
      dir: path.join(homeDir, ".gemini", "antigravity", "builtin", "skills"),
      kind: "recursive-skills",
    },
    {
      source: "agy-plugins",
      dir: path.join(homeDir, ".gemini", "config", "plugins"),
      kind: "recursive-skills",
    },
  ];
  return roots;
}

export function scanSkillsReadOnly(options: ScanOptions = {}): DiscoveredSkill[] {
  const homeDir = options.homeDir ?? os.homedir();
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFilesPerRoot = options.maxFilesPerRoot ?? DEFAULT_MAX_FILES_PER_ROOT;

  const roots: ScanRoot[] = getDefaultScanRoots(homeDir);
  if (options.customDirs) {
    for (const custom of options.customDirs) {
      const trimmed = custom.trim();
      if (!trimmed) continue;
      roots.push({ source: "custom", dir: trimmed, kind: "recursive-skills" });
    }
  }

  const results: DiscoveredSkill[] = [];
  const seenPaths = new Set<string>();

  for (const root of roots) {
    let files: string[];
    if (root.kind === "command-files") {
      files = walkLimited(root.dir, 3, maxFilesPerRoot, (name) => name.toLowerCase().endsWith(".md"));
    } else {
      files = walkLimited(
        root.dir,
        4,
        maxFilesPerRoot,
        (name) => name.toUpperCase() === "SKILL.MD",
      );
    }

    for (const filePath of files) {
      const normPath = path.resolve(filePath).toLowerCase();
      if (seenPaths.has(normPath)) continue;
      seenPaths.add(normPath);

      const content = readSmallTextFile(filePath, maxFileBytes);
      if (!content) continue;

      const fm = parseFrontmatter(content);
      const isCommand = root.kind === "command-files";
      const fallbackName = isCommand
        ? path.basename(filePath, path.extname(filePath))
        : path.basename(path.dirname(filePath));
      const name = (fm.name && fm.name.trim()) || fallbackName;
      const trigger = isCommand ? `/${name}` : name;
      const description = buildOneLineSummary(fm.description, content);
      const optIn = detectOptIn(fm.description ?? content.slice(0, 600));
      const rel = path.relative(root.dir, filePath).replace(/\\/g, "/");

      results.push({
        uid: `${root.source}:${rel}`,
        source: root.source,
        name,
        trigger,
        description,
        filePath,
        optIn,
      });
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return results;
}
