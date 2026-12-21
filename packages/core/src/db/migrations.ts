/**
 * Schema migrations, applied in order and tracked with `PRAGMA user_version`.
 * Never edit a shipped migration; add a new one. docs/ARCHITECTURE.md (Database) describes the schema.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    root TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    remote_url TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,
    agent TEXT NOT NULL,
    external_id TEXT NOT NULL,
    cwd TEXT,
    cwd_from_main INTEGER NOT NULL DEFAULT 0,
    root TEXT,
    project_id INTEGER REFERENCES projects(id),
    project_status TEXT NOT NULL DEFAULT 'pending',
    project_via TEXT,
    git_remote TEXT,
    started_at TEXT,
    last_event_at TEXT,
    documents_captured_at TEXT,
    UNIQUE (agent, external_id)
  );
  CREATE INDEX sessions_project ON sessions(project_id);
  CREATE INDEX sessions_status ON sessions(project_status);

  CREATE TABLE source_files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    agent TEXT NOT NULL,
    role TEXT NOT NULL,
    session_id INTEGER REFERENCES sessions(id),
    size INTEGER NOT NULL DEFAULT 0,
    mtime_ms REAL NOT NULL DEFAULT 0,
    inode INTEGER NOT NULL DEFAULT 0,
    consumed_offset INTEGER NOT NULL DEFAULT 0,
    parser_version INTEGER NOT NULL DEFAULT 0,
    state TEXT,
    parse_errors INTEGER NOT NULL DEFAULT 0,
    filter_counts TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    gone_at TEXT,
    ingested_at TEXT
  );
  CREATE INDEX source_files_session ON source_files(session_id);

  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    source_file_id INTEGER NOT NULL REFERENCES source_files(id) ON DELETE CASCADE,
    line_offset INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL,
    ts TEXT NOT NULL,
    tool TEXT,
    call_id TEXT,
    dedupe_key TEXT,
    is_replay INTEGER NOT NULL DEFAULT 0,
    path TEXT,
    start_line INTEGER,
    end_line INTEGER,
    data TEXT NOT NULL,
    result_lines INTEGER,
    result_evidence TEXT,
    result_error INTEGER,
    exit_code INTEGER,
    UNIQUE (source_file_id, line_offset, seq)
  );
  CREATE UNIQUE INDEX events_dedupe ON events(dedupe_key) WHERE dedupe_key IS NOT NULL;
  CREATE INDEX events_session ON events(session_id, ts);
  CREATE INDEX events_call ON events(call_id) WHERE call_id IS NOT NULL;
  CREATE INDEX events_kind_path ON events(kind, path);

  CREATE TABLE documents (
    id INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    project_id INTEGER REFERENCES projects(id),
    path TEXT NOT NULL UNIQUE,
    rel_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    skill_name TEXT,
    skill_dir TEXT,
    read_only INTEGER NOT NULL DEFAULT 0,
    size INTEGER,
    mtime_ms REAL,
    current_hash TEXT,
    first_observed_at TEXT NOT NULL,
    gone_at TEXT
  );
  CREATE INDEX documents_project ON documents(project_id, rel_path);

  CREATE TABLE document_versions (
    id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES documents(id),
    hash TEXT NOT NULL,
    line_count INTEGER NOT NULL,
    byte_size INTEGER NOT NULL,
    first_observed_at TEXT NOT NULL,
    UNIQUE (document_id, hash)
  );

  CREATE TABLE sections (
    version_id INTEGER NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    level INTEGER NOT NULL,
    title TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    PRIMARY KEY (version_id, idx)
  );

  CREATE TABLE session_documents (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    document_id INTEGER NOT NULL REFERENCES documents(id),
    hash TEXT,
    captured_at TEXT NOT NULL,
    PRIMARY KEY (session_id, document_id)
  );
  `,
  // Content transitions of every document, at the time Tripup observed them (hash NULL = removed).
  // document_versions.first_observed_at cannot answer "which content at time T" once content returns
  // to an earlier version (A → B → A).
  `
  CREATE TABLE document_observations (
    document_id INTEGER NOT NULL REFERENCES documents(id),
    observed_at TEXT NOT NULL,
    hash TEXT
  );
  CREATE INDEX document_observations_doc ON document_observations(document_id, observed_at);
  INSERT INTO document_observations (document_id, observed_at, hash)
    SELECT document_id, first_observed_at, hash FROM document_versions;
  `,
  // Phase 2: detection, fixes, follow-up, settings.
  `
  ALTER TABLE events ADD COLUMN result_excerpt TEXT;

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- What the worker last detected per session and detector. A missing row, an older version, or a
  -- different last_event_at means the session is detected again.
  CREATE TABLE session_detections (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    detector TEXT NOT NULL,
    version INTEGER NOT NULL,
    last_event_at TEXT,
    detected_at TEXT NOT NULL,
    error TEXT,
    raw_output TEXT,
    PRIMARY KEY (session_id, detector)
  );

  -- Which catalog document each event touched (reads, searches, commands naming a skill, skill loads).
  CREATE TABLE document_touches (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL REFERENCES documents(id),
    PRIMARY KEY (event_id, document_id)
  );
  CREATE INDEX document_touches_doc ON document_touches(document_id, session_id);
  CREATE INDEX document_touches_session ON document_touches(session_id);

  CREATE TABLE findings (
    id INTEGER PRIMARY KEY,
    session_id INTEGER REFERENCES sessions(id),
    detector TEXT NOT NULL,
    detector_version INTEGER NOT NULL,
    tripup_key TEXT NOT NULL,
    scope_project_id INTEGER REFERENCES projects(id),
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    document_id INTEGER REFERENCES documents(id),
    applicable INTEGER NOT NULL,
    event_ids TEXT NOT NULL,
    first_ts TEXT NOT NULL,
    last_ts TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX findings_session ON findings(session_id, detector);
  CREATE INDEX findings_tripup ON findings(tripup_key);
  CREATE INDEX findings_scope ON findings(scope_project_id, detector);

  -- User corrections the detect provider found, keyed by the message's dedupe key (stable across re-ingest).
  CREATE TABLE corrections (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    message_key TEXT NOT NULL,
    rule TEXT NOT NULL,
    applies_tool TEXT,
    applies_pattern TEXT,
    PRIMARY KEY (session_id, message_key, rule)
  );

  CREATE TABLE fix_proposals (
    id INTEGER PRIMARY KEY,
    tripup_key TEXT NOT NULL,
    detector TEXT NOT NULL,
    scope_project_id INTEGER REFERENCES projects(id),
    subject TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    provider TEXT NOT NULL,
    model TEXT,
    kind TEXT,
    summary TEXT,
    rationale TEXT,
    changes TEXT,
    base_hashes TEXT,
    diffs TEXT,
    prompt TEXT NOT NULL,
    raw_output TEXT,
    escalated_from INTEGER REFERENCES fix_proposals(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX fix_proposals_tripup ON fix_proposals(tripup_key);

  CREATE TABLE applies (
    id INTEGER PRIMARY KEY,
    proposal_id INTEGER NOT NULL REFERENCES fix_proposals(id),
    applied_at TEXT NOT NULL,
    reverted_at TEXT,
    files TEXT NOT NULL
  );
  CREATE INDEX applies_proposal ON applies(proposal_id);

  CREATE TABLE prompt_acks (
    role TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    acknowledged_at TEXT NOT NULL,
    PRIMARY KEY (role, scope_key, provider)
  );
  `,
  // Phase 2 review: fix journal, the fix's own subject document, direct vs skill touches, stable
  // correction clusters, and acknowledgements bound to a prompt shape.
  `
  -- Apply and revert are journaled here before any file is touched; a pending row at startup is reconciled.
  CREATE TABLE fix_journal (
    id INTEGER PRIMARY KEY,
    proposal_id INTEGER NOT NULL REFERENCES fix_proposals(id),
    action TEXT NOT NULL,
    apply_id INTEGER REFERENCES applies(id),
    state TEXT NOT NULL,
    files TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    error TEXT,
    unrestored TEXT
  );
  CREATE INDEX fix_journal_state ON fix_journal(state);

  ALTER TABLE fix_proposals ADD COLUMN document_id INTEGER REFERENCES documents(id);
  ALTER TABLE fix_proposals ADD COLUMN title TEXT;
  ALTER TABLE fix_proposals ADD COLUMN member TEXT;
  UPDATE fix_proposals SET document_id = (SELECT f.document_id FROM findings f WHERE f.tripup_key = fix_proposals.tripup_key AND f.document_id IS NOT NULL LIMIT 1),
    title = (SELECT max(f.title) FROM findings f WHERE f.tripup_key = fix_proposals.tripup_key);

  -- direct = 1: the event's path is this document; 0: the event touched the skill (load, command, another file in it).
  ALTER TABLE document_touches ADD COLUMN direct INTEGER NOT NULL DEFAULT 1;

  CREATE TABLE correction_clusters (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    rule TEXT NOT NULL,
    negated INTEGER NOT NULL
  );
  CREATE INDEX correction_clusters_project ON correction_clusters(project_id);

  ALTER TABLE prompt_acks ADD COLUMN shape TEXT;
  `,
  // The last sweep's stats survive restarts, so status after a CLI scan reports it.
  `
  CREATE TABLE last_sweep (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    stats TEXT NOT NULL
  );
  `,
  // Manual-only skills (SKILL.md front matter `disable-model-invocation: true`). Forgetting every
  // SKILL.md's stat makes the next sweep read them again and set the flag.
  `
  ALTER TABLE documents ADD COLUMN user_only INTEGER NOT NULL DEFAULT 0;
  UPDATE documents SET size = NULL WHERE kind = 'skill_file' AND path LIKE '%/SKILL.md';
  `,
  // Every repository file agents touch (no hashing), and the file a correction blames.
  `
  CREATE TABLE file_touches (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    rel_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    PRIMARY KEY (event_id, rel_path)
  );
  CREATE INDEX file_touches_path ON file_touches(project_id, rel_path, session_id);
  CREATE INDEX file_touches_session ON file_touches(session_id);

  ALTER TABLE corrections ADD COLUMN source_rel TEXT;
  ALTER TABLE corrections ADD COLUMN source_document_id INTEGER REFERENCES documents(id);
  ALTER TABLE corrections ADD COLUMN source_why TEXT;
  ALTER TABLE corrections ADD COLUMN source_lines TEXT;
  ALTER TABLE corrections ADD COLUMN source_quote TEXT;

  -- The versions of each file an applied fix wrote that still contain the fix (the applied bytes, and
  -- later edits that keep every edit's new text), so a session had the fix even after the file moved on.
  CREATE TABLE fix_versions (
    apply_id INTEGER NOT NULL REFERENCES applies(id),
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (apply_id, path, hash)
  );
  INSERT OR IGNORE INTO fix_versions (apply_id, path, hash)
    SELECT a.id, json_extract(f.value, '$.path'), json_extract(f.value, '$.appliedHash') FROM applies a, json_each(a.files) f;
  `,
];
