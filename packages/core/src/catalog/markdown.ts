import type { Section } from "@tripup/contracts";

/**
 * A skill only its user can invoke: its SKILL.md front matter sets `disable-model-invocation` to
 * true (`true`, `yes`, `on`, quoted or not, a trailing `# comment` allowed). Agents never load such
 * a skill on their own, so it is never "unused" through an agent's fault.
 */
export function isUserOnlySkill(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "---") return false;
    // Top-level keys only (no indentation).
    const match = /^disable[-_]model[-_]invocation\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const value = match[1]!.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    return /^(true|yes|on)$/i.test(value);
  }
  return false;
}

/**
 * ATX headings with the line range each one covers: up to the line before the next heading of the
 * same or a higher level, or the end of the file. Front matter and fenced code are skipped.
 */
export function markdownSections(text: string): Section[] {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  const headings: Array<{ level: number; title: string; line: number }> = [];
  let fence: string | null = null;
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (end > 0) start = end + 1;
  }
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading && heading[2]) headings.push({ level: heading[1]!.length, title: heading[2], line: i + 1 });
  }
  return headings.map((heading, idx) => {
    const next = headings.slice(idx + 1).find((other) => other.level <= heading.level);
    return { idx, level: heading.level, title: heading.title, startLine: heading.line, endLine: next ? next.line - 1 : lines.length };
  });
}
