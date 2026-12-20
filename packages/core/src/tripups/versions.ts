/**
 * Which version of a document an event saw (docs/ARCHITECTURE.md, Catalog): for project documents
 * the hash captured at the session's root, for global documents the latest observation at or before
 * the event. NULL when unknown (before Tripup's first observation, or never captured), so such
 * reads are never attributed to the current content.
 *
 * SQL expression over `d` (documents), `t` (document_touches), and `e` (events).
 */
export const VERSION_SEEN_SQL = `(CASE WHEN d.scope = 'project'
  THEN (SELECT sd.hash FROM session_documents sd WHERE sd.session_id = t.session_id AND sd.document_id = d.id)
  ELSE (SELECT o.hash FROM document_observations o WHERE o.document_id = d.id AND o.observed_at <= e.ts ORDER BY o.observed_at DESC, o.rowid DESC LIMIT 1)
  END)`;
