import { parseRound } from '@r6/rec-parser';

// histogram of held zoom values (rounded to 0.005), only values held >= 0.3 s
const h = new Map<string, number>();
for (const f of process.argv.slice(2)) {
  const r = await parseRound(f);
  for (const t of r.tracks) {
    const v = t.view;
    if (!v) continue;
    for (let i = 0; i + 1 < v.t.length; i++) {
      if (v.zoom[i] !== v.zoom[i + 1]) continue;
      const k = (Math.round(v.zoom[i] * 1000) / 1000).toFixed(3);
      h.set(k, (h.get(k) ?? 0) + (v.t[i + 1] - v.t[i]));
    }
  }
}
const rows = [...h]
  .filter(([, s]) => s > 1)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 30);
for (const [k, s] of rows) {
  const z = Number(k);
  const tanMag = 1 / z;
  const linMag = Math.tan(Math.PI / 4) / Math.tan((Math.PI / 4) * z);
  const linMag60 = Math.tan(Math.PI / 6) / Math.tan((Math.PI / 6) * z);
  console.log(
    k,
    s.toFixed(1) + 's',
    'tan',
    tanMag.toFixed(2),
    'lin@90',
    linMag.toFixed(2),
    'lin@60',
    linMag60.toFixed(2),
  );
}
