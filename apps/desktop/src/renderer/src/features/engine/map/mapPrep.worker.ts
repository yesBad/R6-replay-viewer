/**
 * Map worker (unit 98): runs one `MapPrepRequest` per message (mapPrep.ts) and posts its progress, geometry
 * and raycast messages with their buffers transferred. Started per map load by mapPrepClient.ts and terminated
 * when the load ends or is abandoned.
 */
import { type MapPrepMessage, type MapPrepRequest, PrepFallback, runMapPrep } from './mapPrep';

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<MapPrepRequest>) => void) | null;
  postMessage(m: MapPrepMessage, transfer?: Transferable[]): void;
};

ctx.onmessage = async (e) => {
  const req = e.data;
  try {
    await runMapPrep(req, (m, transfer) => ctx.postMessage(m, transfer));
  } catch (err) {
    ctx.postMessage({
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
      fallback: err instanceof PrepFallback,
    });
  }
};
