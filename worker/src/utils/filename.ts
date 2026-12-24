/**
 * Splits a filename into base + extension for suffixing (e.g. "report.pdf" -> ["report", ".pdf"]).
 * Preserves dotfiles like ".env" as base=".env", ext="".
 */
export function splitFileNameExt(name: string): { base: string; ext: string } {
  const trimmed = name.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return { base: trimmed, ext: '' };
  }
  return {
    base: trimmed.slice(0, lastDot),
    ext: trimmed.slice(lastDot),
  };
}

/**
 * Checks whether an active file with `name` already exists in `folderId`.
 */
export async function hasActiveFileWithName(
  db: D1Database,
  folderId: string | null,
  name: string,
  excludeFileId?: string
): Promise<boolean> {
  if (folderId === null) {
    const sql = excludeFileId
      ? `SELECT 1 AS hit FROM files WHERE folder_id IS NULL AND name = ? AND id != ? AND deleted_at IS NULL AND status IN ('uploading', 'ready') LIMIT 1`
      : `SELECT 1 AS hit FROM files WHERE folder_id IS NULL AND name = ? AND deleted_at IS NULL AND status IN ('uploading', 'ready') LIMIT 1`;
    const row = excludeFileId
      ? await db.prepare(sql).bind(name, excludeFileId).first<{ hit: number }>()
      : await db.prepare(sql).bind(name).first<{ hit: number }>();
    return Boolean(row?.hit);
  }

  const sql = excludeFileId
    ? `SELECT 1 AS hit FROM files WHERE folder_id = ? AND name = ? AND id != ? AND deleted_at IS NULL AND status IN ('uploading', 'ready') LIMIT 1`
    : `SELECT 1 AS hit FROM files WHERE folder_id = ? AND name = ? AND deleted_at IS NULL AND status IN ('uploading', 'ready') LIMIT 1`;
  const row = excludeFileId
    ? await db.prepare(sql).bind(folderId, name, excludeFileId).first<{ hit: number }>()
    : await db.prepare(sql).bind(folderId, name).first<{ hit: number }>();
  return Boolean(row?.hit);
}

/**
 * Resolves a unique filename within `folderId` by appending " (1)", " (2)", ...
 * before the file extension if an active file with the same name already exists.
 */
export async function resolveUniqueFileName(
  db: D1Database,
  folderId: string | null,
  desiredName: string,
  excludeFileId?: string
): Promise<string> {
  const clean = desiredName.trim();
  if (!(await hasActiveFileWithName(db, folderId, clean, excludeFileId))) {
    return clean;
  }

  // Fetch existing sibling names in one query to avoid N round-trips
  const rows =
    folderId === null
      ? await db
          .prepare(
            `SELECT id, name FROM files
             WHERE folder_id IS NULL AND deleted_at IS NULL AND status IN ('uploading', 'ready')`
          )
          .all<{ id: string; name: string }>()
      : await db
          .prepare(
            `SELECT id, name FROM files
             WHERE folder_id = ? AND deleted_at IS NULL AND status IN ('uploading', 'ready')`
          )
          .bind(folderId)
          .all<{ id: string; name: string }>();

  const existing = new Set(
    (rows.results ?? [])
      .filter((r) => !excludeFileId || r.id !== excludeFileId)
      .map((r) => r.name)
  );

  if (!existing.has(clean)) return clean;

  const { base, ext } = splitFileNameExt(clean);
  for (let i = 1; i <= 9999; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  return `${base} (${Date.now().toString(36)})${ext}`;
}
