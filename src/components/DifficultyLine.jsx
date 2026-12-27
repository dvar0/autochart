import { useLayoutEffect, useRef, useState } from "react";
import { skillOf } from "../data/chartDifficulty.js";

// Difficulty through the song as chunky bars, each in the color of the skill
// that makes it hard. Compared takes are plain lines in their own colors.
export function DifficultyLine({ items, duration, top = 5, compare = false, peak = false, barWidth = 6, solos = null }) {
  const box = useRef(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return undefined;
    const measure = () => { setWidth(node.clientWidth); setHeight(node.clientHeight); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const x = (seconds) => (seconds / duration) * width;
  const y = (score) => height - (Math.min(score, top) / top) * (height - 4);
  const rating = items[0]?.rating;
  const bars = [];
  if (width && duration && rating && !compare) {
    const count = Math.max(1, Math.floor(width / barWidth));
    for (let i = 0; i < count; i += 1) {
      // A bar over several stretches shows the hardest of them.
      const from = Math.floor(((i / count) * duration) / rating.step);
      const to = Math.max(from + 1, Math.ceil((((i + 1) / count) * duration) / rating.step));
      let best = -1;
      for (let j = from; j < to && j < rating.line.length; j += 1) if (best < 0 || rating.line[j] > rating.line[best]) best = j;
      if (best < 0 || rating.line[best] < 0.05) continue;
      const at = y(rating.line[best]);
      bars.push(<rect key={i} x={(i * width) / count + 0.75} y={at} width={width / count - 1.5} height={height - at} rx={1.5} style={{ fill: skillOf(rating, rating.made[best])?.color }} />);
    }
  }
  return (
    <span className="diff-line" ref={box}>
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          {peak && rating?.peakSpan && (
            <rect className="diff-peak" x={x(rating.peakSpan[0]) - 3} y={0} width={Math.max(10, x(rating.peakSpan[1] - rating.peakSpan[0]) + 6)} height={height} rx={3} />
          )}
          {bars}
          {width > 0 && duration > 0 && solos?.map((solo) => (
            <rect key={solo.start} className="diff-solo" x={x(solo.start)} y={0} width={Math.max(3, x(solo.end - solo.start))} height={3} rx={1.5} />
          ))}
          {compare && items.map((item) => (
            <polyline
              key={item.take.id}
              points={item.rating.line.map((score, i) => `${x((i + 0.5) * item.rating.step).toFixed(1)},${y(score).toFixed(1)}`).join(" ")}
              style={{ stroke: item.color }}
            />
          ))}
        </svg>
      )}
    </span>
  );
}
