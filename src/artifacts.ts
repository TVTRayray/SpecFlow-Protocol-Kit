import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { exists, fail, templatesDir } from "./util.js";

export interface Requirement {
  name: string;
  body: string;
}

export interface Delta {
  added: Requirement[];
  modified: Requirement[];
  removed: Requirement[];
}

export function requirementsInSection(markdown: string, section: string): Requirement[] {
  const sectionMatch = markdown.match(new RegExp(`^## ${section}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"));
  if (!sectionMatch) return [];
  const requirements: Requirement[] = [];
  const expression = /^### Requirement: (.+?)\s*$([\s\S]*?)(?=^### Requirement:|(?![\s\S]))/gm;
  for (const match of sectionMatch[1].matchAll(expression)) {
    const name = match[1]?.trim() ?? "";
    if (name && !/^<.*>$/.test(name)) requirements.push({ name, body: match[2]?.trim() ?? "" });
  }
  return requirements;
}

export type DesignImpact = "none" | "visual" | "design_system";

export function parseDesignImpact(markdown: string): DesignImpact {
  const match = markdown.match(/^\s*-\s*档位：[^\n]*?\b(none|visual|design_system)\b/m);
  if (!match) fail("proposal.md must declare Design Impact: none, visual, or design_system.");
  return match[1] as DesignImpact;
}

// An artifact counts as written once it differs from the template it was created from. Matching angle brackets
// instead would reject real content such as `Vec<String>` or HTML.
export const ARTIFACT_TEMPLATES: Record<string, string> = { "design.md": "design.template.md", "ux-design.md": "ux-design.template.md" };

export async function completedArtifact(dir: string, artifact: string): Promise<boolean> {
  const path = join(dir, artifact);
  if (!(await exists(path))) return false;
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const content = normalize(await readFile(path, "utf8"));
  const template = await readFile(join(templatesDir, ARTIFACT_TEMPLATES[artifact]!), "utf8");
  return content !== normalize(template) && content !== normalize(template.replaceAll("<change-id>", basename(dir)));
}

export async function assertDesignReady(dir: string): Promise<void> {
  const impact = parseDesignImpact(await readFile(join(dir, "proposal.md"), "utf8"));
  if (impact === "none") return;
  if (!(await completedArtifact(dir, "ux-design.md"))) fail(`Design Impact ${impact} requires a completed ux-design.md.`);
  const proposal = await readFile(join(dir, "proposal.md"), "utf8");
  const evidence = proposal.match(/^\s*-\s*证据路径：\s*(.+)$/m)?.[1]?.trim();
  if (!evidence || /mockup\/截图/.test(evidence) || /^[-—]?$/.test(evidence)) fail(`Design Impact ${impact} requires a visual evidence path in proposal.md.`);
  // Each entry is a URL or a project-root-relative path that must exist: a path that names nothing is no evidence.
  const entries = evidence.split(/[,，、;；\s]+/).map((entry) => entry.replace(/^`|`$/g, "")).filter((entry) => entry && !/^https?:\/\//.test(entry));
  for (const entry of entries) if (!(await exists(entry))) fail(`Design Impact ${impact} evidence ${entry} does not exist (paths are relative to the project root).`);
  if (impact === "design_system" && !(await completedArtifact(dir, "design.md"))) fail("Design Impact design_system requires a completed design.md.");
}

export async function assertDesignQa(dir: string, reportPath: string): Promise<void> {
  const impact = parseDesignImpact(await readFile(join(dir, "proposal.md"), "utf8"));
  if (impact === "none") return;
  const report = await readFile(reportPath, "utf8");
  const section = report.match(/^## Design Conformance\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? "";
  if (!section || /视觉验收清单逐条结果|token 合规检查/.test(section) || !/(\[x\]|pass|通过)/i.test(section)) fail(`Design Impact ${impact} requires completed Design Conformance evidence in the QA report.`);
}

// The verdict(s) a QA report's Verdict section states: backticked words win over prose mentions.
export function reportVerdicts(report: string): string[] {
  const section = report.match(/^## Verdict\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? "";
  const ticked = [...section.matchAll(/`(pass|repair|escalation)`/g)].map((match) => match[1]!);
  const words = ticked.length ? ticked : [...section.matchAll(/\b(pass|repair|escalation)\b/gi)].map((match) => match[1]!.toLowerCase());
  return [...new Set(words)];
}

export function parseDelta(markdown: string): Delta {
  return {
    added: requirementsInSection(markdown, "ADDED Requirements"),
    modified: requirementsInSection(markdown, "MODIFIED Requirements"),
    removed: requirementsInSection(markdown, "REMOVED Requirements"),
  };
}

export function hasDeltaRequirements(delta: Delta): boolean {
  return delta.added.length + delta.modified.length + delta.removed.length > 0;
}

export function parseSystemRequirements(markdown: string): Map<string, Requirement> {
  const requirements = new Map<string, Requirement>();
  for (const match of markdown.matchAll(/^### Requirement: (.+?)\s*$([\s\S]*?)(?=^### Requirement:|(?![\s\S]))/gm)) {
    const name = match[1]?.trim() ?? "";
    if (name) requirements.set(name, { name, body: match[2]?.trim() ?? "" });
  }
  return requirements;
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Hash of every requirement per System Spec domain: what a change's deltas were written against (spec-base.yaml).
export type SpecHashes = Record<string, Record<string, string>>;

export async function systemSpecHashes(dir: string): Promise<SpecHashes> {
  const hashes: SpecHashes = {};
  for (const file of (await exists(dir)) ? (await readdir(dir)).filter((entry) => entry.endsWith(".md")).sort() : []) {
    const requirements = parseSystemRequirements(await readFile(join(dir, file), "utf8"));
    hashes[file.slice(0, -3)] = Object.fromEntries([...requirements.values()].map(({ name, body }) => [name, contentHash(body)]));
  }
  return hashes;
}

export function renderSystemSpec(domain: string, requirements: Map<string, Requirement>): string {
  const entries = [...requirements.values()].map((requirement) => `### Requirement: ${requirement.name}\n\n${requirement.body}`.trim()).join("\n\n");
  return `# System Spec: ${domain}\n\n## Requirements\n\n${entries}\n`;
}
