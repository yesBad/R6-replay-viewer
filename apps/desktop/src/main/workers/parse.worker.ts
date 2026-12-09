/**
 * Parse worker: replay parsing off the main thread. Methods (FROZEN names; units may add):
 *   ping() → 'pong'
 *   parseRound(file) → RoundData   (progress: ParseStep, see parseProgress.ts)
 *   summarizeMatch(folder, source) → MatchSummary
 *   decodeRoundFile(file) → RoundData   (unit 97: a round cache `.r6rd` file read and decoded here, its typed
 *                                        arrays transferred, not copied; the main thread never decodes)
 */
import { summarizeMatch } from '@r6/rec-parser';
import { decodeRoundFile } from './decodeFile';
import { parseRoundWithProgress } from './parseProgress';
import { serveWorker } from './serve';

serveWorker({
  ping: () => 'pong',
  parseRound: ([file], progress) => parseRoundWithProgress(file as string, progress),
  summarizeMatch: ([folder, source]) => summarizeMatch(folder as string, (source as 'game') ?? 'game'),
  decodeRoundFile: ([file]) => decodeRoundFile(file as string),
});
