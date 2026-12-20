import { z } from "zod";
import { Agent } from "./sources.ts";
import { Scope } from "./scopes.ts";

// Detectors, findings, and trip-ups are built in phase 2; these are the shapes docs/ARCHITECTURE.md fixes.

export const DetectorName = z.enum([
  "read_past_end",
  "missing_file",
  "reread_loop",
  "unused_skill",
  "repeated_correction",
]);
export type DetectorName = z.infer<typeof DetectorName>;

export const Finding = z.object({
  id: z.number().int(),
  /** null for scope-level detectors (unused_skill). */
  sessionId: z.number().int().nullable(),
  detector: DetectorName,
  detectorVersion: z.number().int(),
  /** What the finding is about: a document path, a skill name, or a correction rule. */
  subject: z.string(),
  documentId: z.number().int().nullable(),
  eventIds: z.array(z.number().int()),
});
export type Finding = z.infer<typeof Finding>;

/** Trip-ups group findings by (detector, scope, subject); every aggregate is computed by query. */
export const Tripup = z.object({
  key: z.string(),
  detector: DetectorName,
  scope: Scope,
  subject: z.string(),
  documentId: z.number().int().nullable(),
  sessions: z.number().int(),
  findings: z.number().int(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  agents: z.array(Agent),
  /** Plugin and synced documents: shown, never fixed. */
  applicable: z.boolean(),
});
export type Tripup = z.infer<typeof Tripup>;
