/** Sound Lab (FROZEN export; unit 17 owns). SCAFFOLD: lists SoundMap recipes, click to preview. */
import { useSoundMap } from '../../data';
import { Button } from '../../ui';

let ctx: AudioContext | undefined;
async function preview(url: string) {
  ctx ??= new AudioContext();
  const res = await fetch(url);
  const buf = await ctx.decodeAudioData(await res.arrayBuffer());
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
}

export function SoundLabScreen() {
  const { data: map } = useSoundMap();
  const recipes = Object.values(map?.recipes ?? {});
  return (
    <div className="flex flex-col gap-1 p-6" data-testid="soundlab" data-ready={map ? 'true' : undefined}>
      {recipes.map((r) => (
        <div key={r.id} className="flex items-center gap-4 border-b border-border py-1">
          <span className="w-80 font-mono text-sm">{r.id}</span>
          <span className="w-24 text-sm text-muted">{r.bus}</span>
          <Button
            size="sm"
            onClick={() => {
              const l = r.variants[0]?.[0];
              if (l)
                void preview(
                  l.kind === 'vorbis' ? `r6snd://media/${l.mediaId}.ogg` : `r6snd://media/${l.mediaId}.wav`,
                );
            }}
          >
            Play
          </Button>
        </div>
      ))}
    </div>
  );
}
