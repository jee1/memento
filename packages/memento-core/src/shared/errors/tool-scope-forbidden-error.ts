/**
 * Request outside what the caller's API token may do.
 * Mapped by server `mapToolDispatchError` to JSON-RPC `-32003`.
 */
export class ToolScopeForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolScopeForbiddenError';
  }
}
