/**
 * "Plain objects + typed arrays" enforcement for RoundData (CONVENTIONS.md › Data shape). OWNER: unit 05.
 *
 * `plainify` walks a value in place and makes it structured-clone / IPC friendly:
 *  - typed arrays that are views into a larger buffer (e.g. the 30–90 MB decompressed frame stream) are
 *    compacted into their own buffer, so cloning a track never drags the whole stream along;
 *  - Map → object, Set → array, Date → epoch ms, bigint → decimal string, class instance → own fields;
 *  - functions, symbols, DataViews and cycles are dropped; `undefined` object fields are removed;
 *  - plain numbers −0 → 0 (the round cache stores them as JSON, which drops the sign of zero, so a cached
 *    round would differ from a fresh parse; typed arrays are stored binary and keep it).
 * Shared references are preserved (the same input object maps to the same output object).
 */

type AnyTypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

const MAX_WARNINGS = 20;

export function plainify<T>(root: T, warnings: string[] = []): T & {} {
  const memo = new Map<object, unknown>();
  const onStack = new Set<object>();
  let warned = 0;
  const warn = (path: string, what: string) => {
    if (warned++ < MAX_WARNINGS) warnings.push(`plain: ${path || '<root>'}: ${what}`);
  };

  const visit = (v: unknown, path: string): unknown => {
    if (v === null) return v;
    const type = typeof v;
    if (type === 'bigint') {
      warn(path, 'bigint → string');
      return (v as bigint).toString();
    }
    if (type === 'function' || type === 'symbol') {
      warn(path, `${type} dropped`);
      return undefined;
    }
    if (type === 'number') return Object.is(v, -0) ? 0 : v;
    if (type !== 'object') return v;
    const o = v as object;
    if (memo.has(o)) return memo.get(o);
    if (onStack.has(o)) {
      warn(path, 'cycle dropped');
      return undefined;
    }

    if (ArrayBuffer.isView(o)) {
      let out: unknown;
      if (o instanceof DataView) {
        warn(path, 'DataView dropped');
        out = undefined;
      } else if (o instanceof BigInt64Array || o instanceof BigUint64Array) {
        warn(path, `${o.constructor.name} → Float64Array`);
        out = Float64Array.from(o as BigInt64Array, (x) => Number(x));
      } else {
        const ta = o as AnyTypedArray;
        const own = ta.byteOffset === 0 && ta.byteLength === ta.buffer.byteLength;
        const shared = typeof SharedArrayBuffer !== 'undefined' && ta.buffer instanceof SharedArrayBuffer;
        if (own && !shared) out = ta;
        else {
          out = ta.slice();
        }
      }
      memo.set(o, out);
      return out;
    }
    if (o instanceof ArrayBuffer) {
      memo.set(o, o);
      return o;
    }

    onStack.add(o);
    let out: unknown;
    if (Array.isArray(o)) {
      const arr = Object.isFrozen(o) ? [...o] : o;
      for (let i = 0; i < arr.length; i++) arr[i] = visit(arr[i], `${path}[${i}]`);
      out = arr;
    } else if (o instanceof Map) {
      warn(path, 'Map → object');
      const obj: Record<string, unknown> = {};
      for (const [k, x] of o) {
        const nv = visit(x, `${path}.${String(k)}`);
        if (nv !== undefined) obj[String(k)] = nv;
      }
      out = obj;
    } else if (o instanceof Set) {
      warn(path, 'Set → array');
      out = [...o].map((x, i) => visit(x, `${path}[${i}]`));
    } else if (o instanceof Date) {
      warn(path, 'Date → epoch ms');
      out = o.getTime();
    } else {
      const proto = Object.getPrototypeOf(o);
      let target = o as Record<string, unknown>;
      if (proto !== Object.prototype && proto !== null) {
        warn(path, `${proto?.constructor?.name ?? 'class'} instance → plain object`);
        target = { ...target };
      } else if (Object.isFrozen(o) || Object.isSealed(o)) target = { ...target };
      for (const k of Object.keys(target)) {
        const desc = Object.getOwnPropertyDescriptor(target, k);
        if (desc && (desc.get || desc.set)) {
          warn(`${path}.${k}`, 'getter → value');
          const val = desc.get ? desc.get.call(target) : undefined;
          Object.defineProperty(target, k, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        const nv = visit(target[k], path ? `${path}.${k}` : k);
        if (nv === undefined) delete target[k];
        else if (!Object.is(nv, target[k])) target[k] = nv;
      }
      out = target;
    }
    onStack.delete(o);
    memo.set(o, out);
    return out;
  };

  const out = visit(root, '') as T & {};
  if (warned > MAX_WARNINGS) warnings.push(`plain: … ${warned - MAX_WARNINGS} more`);
  return out;
}

/** True when `v` contains only plain objects, arrays, primitives and (own-buffer) typed arrays. */
export function isPlainData(v: unknown, seen = new Set<object>()): boolean {
  if (v === null || v === undefined) return true;
  const type = typeof v;
  if (type === 'bigint' || type === 'function' || type === 'symbol') return false;
  if (type !== 'object') return true;
  const o = v as object;
  if (seen.has(o)) return true;
  seen.add(o);
  if (ArrayBuffer.isView(o))
    return !(o instanceof DataView) && !(o instanceof BigInt64Array) && !(o instanceof BigUint64Array);
  if (Array.isArray(o)) return o.every((x) => isPlainData(x, seen));
  const proto = Object.getPrototypeOf(o);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.keys(o)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (d?.get || d?.set) return false;
    if (!isPlainData((o as Record<string, unknown>)[k], seen)) return false;
  }
  return true;
}
