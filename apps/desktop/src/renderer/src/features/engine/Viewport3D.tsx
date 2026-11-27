/** `<Viewport3D/>` (FROZEN props): full-bleed canvas hosting the Engine. */
import { useEffect, useRef, useState } from 'react';
import { Engine } from './Engine';

export interface Viewport3DProps {
  className?: string;
  onEngine?(engine: Engine | null): void;
}

let currentEngine: Engine | null = null;
/** The live engine (null when no viewport is mounted). For HUD/minimap that need ctx access. */
export function getEngine(): Engine | null {
  return currentEngine;
}

export function Viewport3D({ className, onEngine }: Viewport3DProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let engine: Engine | null = null;
    try {
      engine = new Engine(canvas);
      currentEngine = engine;
      onEngine?.(engine);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    return () => {
      if (currentEngine === engine) currentEngine = null;
      onEngine?.(null);
      engine?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className={`absolute inset-0 ${className ?? ''}`} data-testid="viewport3d">
      <canvas ref={ref} className="block h-full w-full" data-testid="engine-canvas" />
      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-bg text-info">
          WebGL unavailable: {error}
        </div>
      )}
    </div>
  );
}
