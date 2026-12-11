/**
 * How the Game files UI talks to main: `depot:*` invokes through the bridge and `depot:*` events through the
 * shared `data/events.ts` subscription (one bridge listener per event).
 *
 * E2E seam. The real depot service (unit 75, `main/depot`) is reachable through the preload (`depot:*` is on
 * its allow-list), but its states depend on DepotDownloader, a Steam login and the network, so a spec cannot
 * reach them on demand. When the app runs with `launch.e2e`, the test hook `depot.inject` lets a spec answer
 * chosen `depot:*` invokes and emit `depot:*` events into this module:
 *
 *   window.__r6test.hooks['depot.inject']({ stub: { 'depot:getStatus': status } })
 *   window.__r6test.hooks['depot.inject']({ emit: { event: 'depot:qr', payload: prompt } })
 *   window.__r6test.hooks['depot.inject']({ stub: { 'depot:login': { hold: true } } })
 *   window.__r6test.hooks['depot.inject']({ release: { channel: 'depot:login', value: login } })
 *   window.__r6test.hooks['depot.inject']({ calls: true })   → invokes seen so far (channel + args)
 *   window.__r6test.hooks['depot.inject']({ reset: true })
 *
 * A stubbed channel answers with its value; an `{ error }` value rejects, and a `{ hold: true }` value keeps the
 * call pending until a `release` answers it (a login waiting for its scan). Channels that are not stubbed go to
 * main as usual. Outside e2e the hook is never registered.
 */
import type { IpcArgs, IpcEventMap, IpcResult } from '@r6/shared';
import { invoke } from '../../bridge';
import { subscribe } from '../../data/events';
import { registerTestHook } from '../../test/r6test';

export type DepotChannel =
  | 'depot:getStatus'
  | 'depot:installTool'
  | 'depot:setToolPath'
  | 'depot:login'
  | 'depot:cancelLogin'
  | 'depot:logout'
  | 'depot:download'
  | 'depot:cancel'
  | 'depot:deleteBuild'
  | 'depot:fetchOodle';

export type DepotEvent = 'depot:status' | 'depot:progress' | 'depot:qr';

interface Injection {
  stubs: Map<string, unknown>;
  calls: { channel: string; args: unknown[] }[];
  held: Map<string, ((v: unknown) => void)[]>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** Answer of a stub: its value (structured-clone semantics, as over IPC), or a rejection for `{ error }`. */
function answer(v: unknown): unknown {
  if (isObj(v) && 'error' in v) throw new Error(String(v.error));
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

let injection: Injection | undefined;
/** Local fan-out of every depot subscriber, so injected events reach subscriptions made before injection. */
const listeners = new Map<string, Set<(p: unknown) => void>>();

export async function depotInvoke<C extends DepotChannel>(
  channel: C,
  ...args: IpcArgs<C>
): Promise<IpcResult<C>> {
  if (injection) {
    injection.calls.push({ channel, args });
    if (injection.stubs.has(channel)) {
      const v = injection.stubs.get(channel);
      if (isObj(v) && v.hold === true) {
        const held = injection.held;
        const value = await new Promise<unknown>((res) => {
          held.set(channel, [...(held.get(channel) ?? []), res]);
        });
        return answer(value) as IpcResult<C>;
      }
      return answer(v) as IpcResult<C>;
    }
  }
  return invoke(channel, ...args);
}

/**
 * Subscribe to a depot event. The preload's channel allow-list may refuse the event (it throws
 * synchronously): that is reported once through `onBlocked` and the subscription is a no-op.
 */
export function depotSubscribe<E extends DepotEvent>(
  event: E,
  cb: (payload: IpcEventMap[E]) => void,
  onBlocked?: (message: string) => void,
): () => void {
  let off = () => {};
  try {
    off = subscribe(event, cb);
  } catch (e) {
    onBlocked?.(e instanceof Error ? e.message : String(e));
  }
  const set = listeners.get(event) ?? new Set();
  listeners.set(event, set);
  const f = cb as (p: unknown) => void;
  set.add(f);
  return () => {
    off();
    set.delete(f);
  };
}

export interface InjectOp {
  stub?: Record<string, unknown>;
  unstub?: string[];
  emit?: { event: DepotEvent; payload: unknown };
  release?: { channel: DepotChannel; value: unknown };
  calls?: boolean;
  reset?: boolean;
}

function inject(op: InjectOp | undefined): unknown {
  const inj = injection;
  if (!inj || !op) return undefined;
  if (op.reset) {
    inj.stubs.clear();
    inj.calls.length = 0;
  }
  for (const [k, v] of Object.entries(op.stub ?? {})) inj.stubs.set(k, v);
  for (const k of op.unstub ?? []) inj.stubs.delete(k);
  if (op.release) {
    const waiting = inj.held.get(op.release.channel) ?? [];
    inj.held.delete(op.release.channel);
    for (const res of waiting) res(op.release.value);
  }
  if (op.emit) for (const cb of [...(listeners.get(op.emit.event) ?? [])]) cb(op.emit.payload);
  if (op.calls) return inj.calls.map((c) => ({ ...c }));
  return true;
}

/** Enable the injection seam (e2e launches only; also used by unit tests). */
export function enableDepotInjection(): void {
  if (injection) return;
  injection = { stubs: new Map(), calls: [], held: new Map() };
  registerTestHook('depot.inject', ((op?: InjectOp) => inject(op)) as () => unknown);
}

export function depotInjectionEnabled(): boolean {
  return !!injection;
}

/** Test helper. */
export function resetDepotInjectionForTest(): void {
  injection = undefined;
}

/** Direct access for unit tests (same as the e2e hook). */
export function injectDepot(op: InjectOp): unknown {
  return inject(op);
}
