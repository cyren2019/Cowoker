/** Minimal audit boundary so services stay testable without a database. */
export interface AuditSink {
  record(actor: null, action: string, target: string, detail?: unknown): Promise<void>;
}

/** A failed audit write must not hide the domain outcome being audited. */
export async function recordAuditSafely(
  audit: AuditSink | undefined,
  action: string,
  target: string,
  detail: Record<string, unknown>,
  scope = 'audit',
): Promise<void> {
  if (!audit) return;
  try {
    await audit.record(null, action, target, detail);
  } catch (error) {
    console.error(`[audit] ${scope}:`, error);
  }
}
