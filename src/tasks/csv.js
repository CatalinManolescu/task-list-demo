/**
 * RFC 4180 CSV serialization for the tasks export (ADR-012 / m8.5).
 *
 * Rules (per the ADR):
 * - Fixed column order: id, title, description, status, priority, due_at,
 *   created_at, updated_at, tags.
 * - Every field is always quoted; internal `"` doubles to `""`. Always-
 *   quoting is unambiguously valid and removes quoting-edge-case bugs
 *   (commas/newlines inside descriptions are handled by the same rule).
 * - Formula-injection escaping: a field whose first character is `=`, `+`,
 *   `-`, `@`, TAB, or CR gets a leading `'` (OWASP CSV-injection
 *   mitigation). Cosmetic trade-off for values legitimately starting with
 *   `-` is accepted.
 * - CRLF line endings; `null` due_at serializes as empty; tags are
 *   semicolon-joined names.
 */

export const CSV_COLUMNS = Object.freeze([
  'id',
  'title',
  'description',
  'status',
  'priority',
  'due_at',
  'created_at',
  'updated_at',
  'tags'
]);

const FORMULA_PREFIXES = new Set(['=', '+', '-', '@', '\t', '\r']);

/**
 * Escape one field per the rules above and wrap it in quotes.
 *
 * @param {unknown} value cell value; null/undefined become empty string
 * @returns {string} the quoted CSV field
 */
function quoteField(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (text.length > 0 && FORMULA_PREFIXES.has(text[0])) {
    text = `'${text}`;
  }
  return `"${text.replaceAll('"', '""')}"`;
}

/**
 * Serialize task rows (with `tags` arrays merged, ADR-011) to CSV text.
 *
 * @param {Array<object>} tasks rows from exportList, tags merged
 * @returns {string} CSV document with header row and CRLF endings
 */
export function tasksToCsv(tasks) {
  const lines = [CSV_COLUMNS.map(quoteField).join(',')];
  for (const task of tasks) {
    const cells = [
      task.id,
      task.title,
      task.description,
      task.status,
      task.priority,
      task.due_at, // null → ''
      task.created_at,
      task.updated_at,
      (task.tags ?? []).map((tag) => tag.name).join(';')
    ];
    lines.push(cells.map(quoteField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export default tasksToCsv;