import { homedir } from "node:os";

/** Plain-text output helpers: aligned tables, short times and paths. */

export function table(headers: string[], rows: Array<Array<string | number | boolean | null>>): string {
  if (rows.length === 0) return "";
  const cells = rows.map((row) => row.map((cell) => (cell === null ? "-" : typeof cell === "boolean" ? (cell ? "yes" : "no") : String(cell))));
  const widths = headers.map((header, i) => Math.max(header.length, ...cells.map((row) => row[i]!.length)));
  const line = (row: string[]) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...cells.map(line)].join("\n");
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** "3m ago", "5h ago", "12d ago", or the date for anything older than 60 days. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "-";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days <= 60 ? `${days}d ago` : iso.slice(0, 10);
}

export function tildify(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export const shortKey = (key: string) => key.slice(0, 8);
