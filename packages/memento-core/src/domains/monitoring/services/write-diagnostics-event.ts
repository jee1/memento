import type { RuntimeDiagnosticsLogger } from './runtime-diagnostics-logger.js';

export async function writeDiagnosticsEvent(
  diagnosticsLogger: Pick<RuntimeDiagnosticsLogger, 'writeEvent'> | undefined,
  event: Record<string, unknown>
): Promise<void> {
  if (!diagnosticsLogger) {
    return;
  }

  try {
    await diagnosticsLogger.writeEvent({
      timestamp: new Date().toISOString(),
      ...event
    });
  } catch {
    return;
  }
}
