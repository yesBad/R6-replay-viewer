/**
 * Oodle worker (unit 19): DLL discovery (directory walk over Steam libraries) and validation by loading
 * (koffi) off the main thread.
 *   ping() → 'pong'
 *   find(opts: FindOptions) → OodleCandidate[]
 *   probe(path: string) → OodleProbe
 */
import { serveWorker } from '../workers/serve';
import { type FindOptions, findCandidates, probeOodleDll } from './oodle';

serveWorker({
  ping: () => 'pong',
  find: ([opts]) => findCandidates((opts as FindOptions | undefined) ?? {}),
  probe: ([file]) => probeOodleDll(String(file)),
});
