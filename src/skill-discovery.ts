/**
 * Skill discovery and metadata parsing module.
 *
 * Discovers Agent Skills from a directory, parses YAML frontmatter,
 * and generates server instructions XML.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Annotations } from "@modelcontextprotocol/server";

/**
 * Source information for a skill.
 * Indicates whether the skill comes from a local directory or GitHub repository.
 */
export interface SkillSource {
  type: "local" | "github" | "bundled" | "well-known";
  displayName: string; // "Local", "owner/repo", "Bundled", or "<origin><base-path>"
  prefix: string; // Namespace prefix for skill names (e.g., "my-project", "owner-repo", "" for bundled)
  owner?: string; // GitHub org/user (only for github type)
  repo?: string; // GitHub repo name (only for github type)
  origin?: string; // Well-known origin (only for well-known type, e.g. "https://example.com")
}

/**
 * Default source for skills discovered without explicit source info.
 */
export const DEFAULT_SKILL_SOURCE: SkillSource = {
  type: "local",
  displayName: "Local",
  prefix: "local",
};

/**
 * Source for skills bundled with the server package.
 */
export const BUNDLED_SKILL_SOURCE: SkillSource = {
  type: "bundled",
  displayName: "Bundled",
  prefix: "",
};

/**
 * Metadata extracted from a skill's SKILL.md frontmatter.
 */
export interface SkillMetadata {
  name: string; // Qualified name with prefix (e.g., "my-project__commit")
  baseName: string; // Original name from frontmatter (e.g., "commit")
  description: string;
  path: string; // Full path to SKILL.md
  frontmatter: Record<string, unknown>; // Verbatim SKILL.md frontmatter (SEP-2640 entry field)
  disableModelInvocation?: boolean; // When true, exclude from tool description
  userInvocable?: boolean; // When false, exclude from prompts (default: true)
  // Computed effective values (after config overrides applied)
  effectiveAssistantInvocable: boolean; // True if model can auto-invoke
  effectiveUserInvocable: boolean; // True if appears in prompts menu
  isAssistantOverridden: boolean; // True if config override exists
  isUserOverridden: boolean; // True if config override exists
  // Source information
  source: SkillSource; // Where this skill came from (local or GitHub)
}

/**
 * Find the SKILL.md file in a skill directory.
 * Prefers SKILL.md (uppercase) but accepts skill.md (lowercase).
 */
function findSkillMd(skillDir: string): string | null {
  for (const name of ["SKILL.md", "skill.md"]) {
    const filePath = path.join(skillDir, name);
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }
  return null;
}

/**
 * Parse YAML frontmatter from SKILL.md content.
 * Returns the parsed metadata and the markdown body.
 */
function parseFrontmatter(content: string): { metadata: Record<string, unknown>; body: string } {
  if (!content.startsWith("---")) {
    throw new Error("SKILL.md must start with YAML frontmatter (---)");
  }

  // Line-anchored so a `---` inside the body or a YAML value does not end the
  // frontmatter early. Same match the SEP-2640 SDK uses, so the entry's
  // verbatim `frontmatter` agrees with what a host parses from the file.
  const match = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    throw new Error("SKILL.md frontmatter not properly closed with ---");
  }

  const frontmatterStr = match[1];
  const body = content.slice(match[0].length).trim();

  const metadata = parseYaml(frontmatterStr) as Record<string, unknown>;
  if (typeof metadata !== "object" || metadata === null) {
    throw new Error("SKILL.md frontmatter must be a YAML mapping");
  }

  return { metadata, body };
}

/**
 * Sanitize a prefix string for use in qualified skill names.
 * Replaces spaces with hyphens and strips special characters.
 */
export function sanitizePrefix(raw: string): string {
  return raw
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9\-_.]/g, "")
    .replace(/^-+|-+$/g, "");
}

/**
 * Compute the qualified name for a skill by combining prefix and base name.
 * If prefix is empty, returns the base name unchanged.
 */
function qualifyName(prefix: string, baseName: string): string {
  const sanitized = sanitizePrefix(prefix);
  if (!sanitized) return baseName;
  return `${sanitized}__${baseName}`;
}

/**
 * Compute the SEP-2640 <skill-path> for a skill.
 *
 * Bundled (empty prefix) → baseName
 * Other → "<sanitizePrefix(prefix)>/<baseName>"
 *
 * The final segment always equals the frontmatter `name`, per SEP.
 */
export function getSkillPath(skill: SkillMetadata): string {
  const prefix = sanitizePrefix(skill.source.prefix);
  return prefix ? `${prefix}/${skill.baseName}` : skill.baseName;
}

/**
 * Build a full skill resource URI for a file relative to the skill root.
 * Per-segment encoding preserves slashes between path segments.
 */
export function buildSkillResourceUri(skill: SkillMetadata, fileRelPath: string): string {
  const skillPath = getSkillPath(skill);
  const encodedFile = fileRelPath.split("/").map(encodeURIComponent).join("/");
  return `skill://${skillPath}/${encodedFile}`;
}

/**
 * Parse a skill:// URI into a (skill, fileRelPath) pair.
 *
 * Walks skillMap to disambiguate <skill-path> from <file-path>, since the URI
 * itself does not encode where the skill segment ends. Longest-path-first
 * matching handles overlapping prefixes (e.g., foo/bar vs foo/bar/baz).
 *
 * Returns null if the URI is not a skill:// URI or no skill matches.
 */
export function parseSkillResourceUri(
  uri: string,
  skillMap: Map<string, SkillMetadata>
): { skill: SkillMetadata; fileRelPath: string } | null {
  const m = uri.match(/^skill:\/\/(.+)$/);
  if (!m) return null;
  // Decode per-segment so segments containing literal %2F round-trip cleanly.
  const remainder = m[1].split("/").map(decodeURIComponent).join("/");
  const candidates = Array.from(skillMap.values())
    .map((s) => ({ s, p: getSkillPath(s) }))
    .sort((a, b) => b.p.length - a.p.length);
  for (const { s, p } of candidates) {
    if (remainder.startsWith(p + "/")) {
      const fileRelPath = remainder.slice(p.length + 1);
      // Reject URIs with no file segment (e.g., legacy "skill://name/").
      // SEP-2640 requires SKILL.md to be explicit in the URI.
      if (fileRelPath === "") return null;
      return { skill: s, fileRelPath };
    }
  }
  return null;
}

/**
 * Build the SEP-2640 discovery index document.
 *
 * All skills are emitted as type "skill-md" with a URL pointing to their
 * SKILL.md resource. Archive and resource-template entry types are out of
 * scope for this server.
 */
export function buildSkillIndex(skillMap: Map<string, SkillMetadata>): {
  $schema: string;
  skills: Array<{ name: string; type: "skill-md"; description: string; url: string }>;
} {
  const skills: Array<{ name: string; type: "skill-md"; description: string; url: string }> = [];
  for (const skill of skillMap.values()) {
    skills.push({
      name: skill.baseName,
      type: "skill-md",
      description: skill.description,
      url: buildSkillResourceUri(skill, "SKILL.md"),
    });
  }
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills,
  };
}

/** Category levels discoverSkills descends below the directory it is given. */
export const MAX_CATEGORY_DEPTH = 3;

/**
 * Discover all skills in a directory.
 * Scans for subdirectories containing SKILL.md files. A subdirectory without
 * one is a category and is scanned too, up to `categoryDepth` levels down.
 * Dot directories and node_modules are never categories.
 *
 * @param skillsDir - The directory to scan for skills
 * @param source - Optional source info to attach to discovered skills
 * @param categoryDepth - Category levels to descend. 0 reads one level only.
 */
export function discoverSkills(
  skillsDir: string,
  source?: SkillSource,
  categoryDepth: number = MAX_CATEGORY_DEPTH
): SkillMetadata[] {
  const skills: SkillMetadata[] = [];

  if (!fs.existsSync(skillsDir)) {
    console.error(`Skills directory not found: ${skillsDir}`);
    return skills;
  }

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const skillDir = path.join(skillsDir, entry.name);
    const skillMdPath = findSkillMd(skillDir);

    if (!skillMdPath) {
      // No SKILL.md — treat as an organisational category directory and recurse.
      // The spec allows <skill-path> to be nested to arbitrary depth, with
      // preceding segments as a server-chosen organisational prefix.
      const isCategory = !entry.name.startsWith(".") && entry.name !== "node_modules";
      if (categoryDepth > 0 && isCategory) {
        skills.push(...discoverSkills(skillDir, source, categoryDepth - 1));
      }
      continue;
    }

    try {
      const content = fs.readFileSync(skillMdPath, "utf-8");
      const { metadata } = parseFrontmatter(content);

      const name = metadata.name;
      const description = metadata.description;
      const disableModelInvocation = metadata["disable-model-invocation"];
      const userInvocable = metadata["user-invocable"];
      if (typeof name !== "string" || !name.trim()) {
        console.error(`Skill at ${skillDir}: missing or invalid 'name' field`);
        continue;
      }
      if (typeof description !== "string" || !description.trim()) {
        console.error(`Skill at ${skillDir}: missing or invalid 'description' field`);
        continue;
      }

      const effectiveAssistant = disableModelInvocation !== true;
      const effectiveUser = userInvocable !== false;
      const baseName = (name as string).trim();
      const skillSource = source || DEFAULT_SKILL_SOURCE;
      const qualifiedName = qualifyName(skillSource.prefix, baseName);
      skills.push({
        name: qualifiedName,
        baseName,
        description: description.trim(),
        path: skillMdPath,
        frontmatter: metadata,
        disableModelInvocation: disableModelInvocation === true,
        userInvocable: userInvocable !== false, // Default to true
        // Initialize effective values from frontmatter (overrides applied later)
        effectiveAssistantInvocable: effectiveAssistant,
        effectiveUserInvocable: effectiveUser,
        isAssistantOverridden: false,
        isUserOverridden: false,
        // Source info (local or GitHub)
        source: skillSource,
      });
    } catch (error) {
      console.error(`Failed to parse skill at ${skillDir}:`, error);
    }
  }

  return skills;
}

/**
 * Escape special XML characters.
 */
function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generate the server instructions with available skills.
 * Includes a brief preamble about skill usage following the Agent Skills spec.
 */
export function generateInstructions(skills: SkillMetadata[]): string {
  const preamble = `# Skills

When a user's task matches a skill description below: 1) activate it, 2) follow its instructions completely.

`;

  if (skills.length === 0) {
    return preamble + "<available_skills>\n</available_skills>";
  }

  const lines: string[] = ["<available_skills>"];

  for (const skill of skills) {
    lines.push("<skill>");
    lines.push(`<name>${escapeXml(skill.name)}</name>`);
    lines.push(`<description>${escapeXml(skill.description)}</description>`);
    lines.push(`<uri>${escapeXml(buildSkillResourceUri(skill, "SKILL.md"))}</uri>`);
    lines.push(`<location>${escapeXml(skill.path)}</location>`);
    lines.push("</skill>");
  }

  lines.push("</available_skills>");

  return preamble + lines.join("\n");
}

/**
 * Load the full content of a skill's SKILL.md file.
 */
export function loadSkillContent(skillPath: string): string {
  return fs.readFileSync(skillPath, "utf-8");
}

/**
 * Create a map from skill name to skill metadata for fast lookup.
 * Uses first-wins behavior: if duplicate names exist, the first occurrence is kept.
 */
export function createSkillMap(skills: SkillMetadata[]): Map<string, SkillMetadata> {
  const map = new Map<string, SkillMetadata>();
  for (const skill of skills) {
    if (map.has(skill.name)) {
      const existing = map.get(skill.name)!;
      console.error(
        `Warning: Duplicate skill name "${skill.name}" found at ${skill.path} - ` +
        `keeping first occurrence from ${existing.path}`
      );
    } else {
      map.set(skill.name, skill);
    }
  }
  return map;
}

/**
 * Invocation override settings per skill (imported type reference).
 */
interface SkillInvocationOverrides {
  assistant?: boolean;
  user?: boolean;
}

/**
 * Apply invocation overrides from config to compute effective values.
 * Returns a new array with updated effective* fields.
 */
export function applyInvocationOverrides(
  skills: SkillMetadata[],
  overrides: Record<string, SkillInvocationOverrides>
): SkillMetadata[] {
  return skills.map((skill) => {
    const override = overrides[skill.name];
    if (!override) {
      return skill; // No override, keep frontmatter defaults
    }

    const hasAssistantOverride = override.assistant !== undefined;
    const hasUserOverride = override.user !== undefined;

    return {
      ...skill,
      effectiveAssistantInvocable: hasAssistantOverride
        ? override.assistant!
        : !skill.disableModelInvocation,
      effectiveUserInvocable: hasUserOverride
        ? override.user!
        : skill.userInvocable !== false,
      isAssistantOverridden: hasAssistantOverride,
      isUserOverridden: hasUserOverride,
    };
  });
}

/**
 * Filter skills that can be invoked by the model (appear in tool description).
 * Uses effective value which considers config overrides.
 */
export function getModelInvocableSkills(skills: SkillMetadata[]): SkillMetadata[] {
  return skills.filter((skill) => skill.effectiveAssistantInvocable);
}

/**
 * Filter skills that can be invoked by the user (appear in prompts menu).
 * Uses effective value which considers config overrides.
 */
export function getUserInvocableSkills(skills: SkillMetadata[]): SkillMetadata[] {
  return skills.filter((skill) => skill.effectiveUserInvocable);
}

/**
 * Compute MCP resource annotations and file size for a skill.
 * Derives audience from effective invocation flags and sets default priority.
 *
 * @param skill - The skill metadata
 * @param priority - Priority hint (0.0 = least important, 1.0 = most important, default 0.5)
 * @returns Object with annotations and optional size (in bytes) for use on MCP resources
 */
export function getResourceAnnotations(
  skill: SkillMetadata,
  priority: number = 0.5
): { annotations: Annotations; size?: number } {
  const clampedPriority = Number.isFinite(priority)
    ? Math.max(0, Math.min(1, priority))
    : 0.5;
  const audience: ("user" | "assistant")[] = [];
  if (skill.effectiveAssistantInvocable) {
    audience.push("assistant");
  }
  if (skill.effectiveUserInvocable) {
    audience.push("user");
  }
  const annotations: Annotations = { audience, priority: clampedPriority };
  let size: number | undefined;
  try {
    const stat = fs.statSync(skill.path);
    annotations.lastModified = stat.mtime.toISOString();
    size = stat.size;
  } catch {
    // Skip lastModified/size if file cannot be stat'd
  }
  return { annotations, size };
}

export const SKILL_COUNT_WARNING_THRESHOLD = 50;

export function warnLargeSkillCount(skillCount: number): void {
  if (skillCount >= SKILL_COUNT_WARNING_THRESHOLD) {
    console.error(
      `Warning: ${skillCount} skills discovered. Large skill counts can degrade LLM performance ` +
      `by bloating tool descriptions. Consider reducing the number of skill directories or ` +
      `setting 'disable-model-invocation: true' in SKILL.md frontmatter for user-only skills.`
    );
  }
}
