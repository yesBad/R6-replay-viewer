/**
 * `<Viewport3D/>` (FROZEN props): full-bleed view of the app's one Engine. The engine lives for the app session
 * (unit 99, ./appEngine.ts): mounting moves its canvas in here and starts the loop, unmounting stops the loop
 * and keeps the engine (shader programs, the last map, the last round's operators) for the next open, unless
 * the keep policy gives the memory back.
 */
import { useEffect, useRef, useState } from 'react';
import { engineHost } from './appEngine';
import type { Engine } from './Engine';

export { getEngine } from './appEngine';

export interface Viewport3DProps {
  className?: string;
  onEngine?(engine: Engine | null): void;
}

export function Viewport3D({ className, onEngine }: Viewport3DProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  // the latest callback, read when the engine arrives or changes (the effect runs once per mount)
  const onEngineRef = useRef(onEngine);
  onEngineRef.current = onEngine;
  useEffect(() => {
    const onEngine = (e: Engine | null) => onEngineRef.current?.(e);
    const host = ref.current;
    if (!host) return;
    let acquired = false;
    try {
      const engine = engineHost.acquire(host);
      acquired = true;
      onEngine(engine);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    // a lost GL context replaced the engine (or no new one could be made)
    const off = engineHost.onChange((engine) => {
      onEngine(engine);
      if (!engine) setError('the WebGL context was lost');
    });
    return () => {
      off();
      onEngine(null);
      if (acquired) engineHost.release(host);
    };
  }, []);
  return (
    <div className={`absolute inset-0 ${className ?? ''}`} data-testid="viewport3d">
      {/* the engine's canvas (data-testid="engine-canvas") is moved in and out of here */}
      <div ref={ref} className="absolute inset-0" data-testid="engine-host" />
      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-bg text-info">
          WebGL unavailable: {error}
        </div>
      )}
    </div>
  );
}
