/**
 * Why a streamed request's work was cancelled. The native server aborts the
 * stream's signal with one of these reasons, so the route can tell a reader
 * who closed the page (nothing failed) from the server's own time limit
 * (a fault worth counting).
 */
export const READER_CLOSED = 'reader_closed';
export const SERVER_TIMEOUT = 'server_timeout';
/** The stream closed after the route ended it itself (an answer, or its own deadline). */
export const RESPONSE_ENDED = 'response_ended';

/**
 * True only when the stream's signal was aborted because the reader went
 * away. The server's time limit and a close after the route ended the
 * stream itself (its own deadline included) are never the reader's.
 */
export function readerClosedStream(signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) && signal?.reason === READER_CLOSED;
}

/**
 * The agent's result, or undefined when the agent failed because the route's
 * own deadline had passed. The deadline ends the stream, the stream's close
 * aborts its signal, and a model call in flight under that signal throws. That
 * throw is the deadline's doing, so the route goes on to its deadline outcome
 * (the turn saved, a 504) and never to request_failed. Any failure before the
 * deadline is rethrown untouched.
 */
export async function resultUnlessDeadline<T>(
  work: Promise<T>,
  deadlineExceeded: () => boolean
): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (!deadlineExceeded()) throw error;
    return undefined;
  }
}
