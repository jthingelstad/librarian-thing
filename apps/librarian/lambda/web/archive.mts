import { handleStreamRequest } from '../chat/runtime.mjs';
import { prewarmArchive } from '../shared/retrieval.mjs';
import { listen, makeServer } from './server.mjs';
listen(makeServer({ archive: handleStreamRequest }, 300));
// After listen: Lambda marks the environment ready once the server listens,
// and the corpora load behind it (shared/retrieval.mts, prewarmArchive).
void prewarmArchive();
