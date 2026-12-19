/** Short, sortable id for one pipeline run, e.g. "r20261219-014511". */
export function newRunId(): string {
  const iso = new Date().toISOString(); // 2026-12-19T01:45:11.813Z
  return `r${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
}
