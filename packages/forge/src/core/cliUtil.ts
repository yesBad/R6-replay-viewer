/** Shared helpers for forge CLI subcommands (each unit's `<dir>/cli.ts` exports `run(args, ctx)`). */
import fs from 'node:fs';
import path from 'node:path';
import { testEnv } from '@r6/shared/node';
import { type Forge, openForge } from './forge';

export interface CliContext {
  /** Open the install with the persistent index (R6_FORGE_INDEX, default .fixtures/forge-index.bin). */
  forge(): Promise<Forge>;
  /** Output dir: `--out <dir>` or `%TEMP%/r6-e2e/<name>`; created. */
  out(name: string): string;
  gameDir: string;
}

export function takeOpt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

export function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

export function makeCliContext(args: string[]): CliContext {
  const env = testEnv();
  const outOpt = takeOpt(args, '--out');
  const gameDir = takeOpt(args, '--game') ?? env.gameDir;
  let forge: Promise<Forge> | undefined;
  return {
    gameDir,
    forge: () => {
      forge ??= openForge({
        gameDir,
        indexPath: env.forgeIndex,
        oodlePath: env.oodleDll,
        onIndexProgress: (p) =>
          process.stderr.write(`\rindexing ${p.done}/${p.total} ${p.forge.padEnd(60).slice(0, 60)}`),
      });
      return forge;
    },
    out: (name) => {
      const dir = outOpt ?? path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'r6-e2e', name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
}

export function notImplemented(cmd: string, unit: string): number {
  console.error(`${cmd}: not implemented yet (unit ${unit})`);
  return 2;
}
