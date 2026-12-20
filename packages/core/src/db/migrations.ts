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
];
