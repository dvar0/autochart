// Beat lines for the highway: one per beat of the time signature, with the
// first beat of each bar marked stronger (2) than the rest (1).
export function computeBeatGrid(tempoMap, resolution, endTime) {
  const times = [];
  const strengths = [];
  if (!tempoMap || !resolution) return { times, strengths };
  const signatures = (tempoMap.timeSignatures || []).filter((ts) => ts.numerator > 0 && ts.denominator > 0);
  if (!signatures.length || signatures[0].tick > 0) signatures.unshift({ tick: 0, numerator: 4, denominator: 4 });
  let sig = 0;
  let tick = 0;
  let beat = 0;
  while (times.length < 200000) {
    const next = signatures[sig + 1];
    if (next && tick >= next.tick) {
      sig++;
      tick = next.tick;
      beat = 0;
      continue;
    }
    const seconds = tempoMap.tickToSeconds(tick);
    if (seconds > endTime + 2) break;
    const { numerator, denominator } = signatures[sig];
    times.push(seconds);
    strengths.push(beat % numerator === 0 ? 2 : 1);
    beat++;
    tick += (resolution * 4) / denominator;
  }
  return { times, strengths };
}
