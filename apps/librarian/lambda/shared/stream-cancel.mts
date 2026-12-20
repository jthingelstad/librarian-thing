/**
 * Why a streamed request's work was cancelled. The native server aborts the
 * stream's signal with one of these reasons, so the route can tell a reader
 * who closed the page (nothing failed) from the server's own time limit
 * (a fault worth counting).
 */
export const READER_CLOSED = 'reader_closed';
export const SERVER_TIMEOUT = 'server_timeout';

/**
 * True when the stream's signal was aborted because the reader went away.
 * An abort with no named reason counts as the reader's too: the stream
 * closing under us is the only other way the signal fires. The server's
 * time limit is never the reader's.
 */
export function readerClosedStream(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  return signal.reason !== SERVER_TIMEOUT;
}
