/**
 * Tables the MCP server creates (src/db/database.ts), not migrateSchema.
 * Hook-only e2e fixtures that insert memories/solutions must create them first.
 */
export interface ExecDb { exec(sql: string): unknown }

export function ensureServerTables(db: ExecDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL,
      memory_type TEXT NOT NULL DEFAULT 'observation', tags TEXT, project TEXT, importance INTEGER DEFAULT 5,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      access_count INTEGER DEFAULT 0, metadata TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, content='memories', content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
    END;
    CREATE TABLE IF NOT EXISTS solutions (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, error_signature TEXT NOT NULL,
      error_message TEXT, solution TEXT NOT NULL, related_files TEXT, keywords TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
}
