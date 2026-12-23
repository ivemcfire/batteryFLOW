import type { Energy, Sample } from '@batteryflow/contract';
import { flows, IDLE_W, routes, type Flow as FlowName } from '@batteryflow/contract/flow';
import { solarShare } from './energy.ts';
import { percent, power } from './format.ts';
import { ARROWS, ICONS } from './icons.tsx';
import { useMedia } from './useMedia.ts';

const RADIUS = 79;
/** The outer wires run this far above and below the one in the middle. */
const LANE = 31;
/** Text needs a circle of a certain size to be readable, so on a small screen only the wires get shorter. */
const WIDE = { width: 996, reach: 386, bend: 162 };
const COMPACT = { width: 632, reach: 231, bend: 80 };

/** Where everything is. Solar and battery are in the middle, grid and house `reach` to the sides. */
function layout({ width, reach, bend }: typeof WIDE) {
  const middle = width / 2;
  const y = 306;
  const grid = { x: middle - reach, y };
  const house = { x: middle + reach, y };
  /** From above (-1) or below (1) in the middle, round to the grid (-1) or the house (1). */
  const curve = (from: -1 | 1, side: -1 | 1) => {
    const x = middle + side * 37;
    const lane = y + from * LANE;
    return `M${x} ${y + from * 150}C${x + side * 10} ${y + from * 62} ${x + side * bend * 0.35} ${lane} ${x + side * bend} ${lane}H${middle + side * (reach - 60)}`;
  };
  const arrow = (side: -1 | 1, lane: number, angle: number) => ({ x: middle + side * (reach - 92), y: y + lane * LANE, angle });
  const label = (side: -1 | 1, dy: number) => ({ x: middle + side * (reach - 125), y: y + dy });
  return {
    at: { grid, house, solar: { x: middle, y: 86 }, battery: { x: middle, y: 526 }, ev: { x: house.x, y: 86 } },
    // Each wire is drawn in one direction, away from its first end. `mid` is a point on it, with the angle the
    // wire runs at there. `label` is where the energy along it is written.
    wires: [
      { ends: ['solar', 'battery'], d: `M${middle} 160V452`, mid: { x: middle, y: 185, angle: 90 }, label: { x: middle, y: 408 } },
      { ends: ['grid', 'house'], d: `M${grid.x + 70} ${y}H${house.x - 70}`, mid: arrow(-1, 0, 0), label: label(-1, -7) },
      { ends: ['solar', 'grid'], d: curve(-1, -1), mid: arrow(-1, -1, 180), label: label(-1, -39) },
      { ends: ['solar', 'house'], d: curve(-1, 1), mid: arrow(1, -1, 0), label: label(1, -39) },
      { ends: ['battery', 'grid'], d: curve(1, -1), mid: arrow(-1, 1, 180), label: label(-1, 55) },
      { ends: ['battery', 'house'], d: curve(1, 1), mid: arrow(1, 1, 0), label: label(1, 55) },
    ],
    // The charger hangs off the house, so its power is part of what the house uses.
    carWire: { d: `M${house.x} 236V156`, mid: { x: house.x, y: 196, angle: -90 } },
  } as const;
}

/** Seconds for one trip. Steps, not a formula, so small changes in power do not make the dot jump. */
const duration = (w: number) => (w > 3000 ? 1.5 : w > 1000 ? 2.5 : w > 300 ? 3.5 : 5);
const figure = (v: number) => v.toFixed(v < 99.95 ? 1 : 0);
/** Five digits would not fit a circle. */
const kwh = (v: number) => (v < 9999.5 ? `${figure(v)} kWh` : `${figure(v / 1000)} MWh`);

interface Props {
  sample: Sample;
  /** Totals for the chosen period. Null while there is nothing to total. */
  energy: Energy['kwh'] | null;
}

/** The whole system in one picture: live power, who supplies whom, and the energy along every route. */
export function PowerFlow({ sample: s, energy: e }: Props) {
  const size = useMedia('(min-width: 960px)') ? WIDE : COMPACT;
  const { at, wires, carWire } = layout(size);
  const live = routes(s);
  // A wire has the colour of what feeds it, also at rest.
  const running = wires.map((wire) => {
    const [a, b] = wire.ends;
    const route = live.find((r) => (r.from === a && r.to === b) || (r.from === b && r.to === a));
    return { ...wire, slot: route?.from ?? a, w: route?.w ?? 0, reverse: route?.from === b };
  });

  // A site without a charger does not send evW, and then nothing about a car is shown.
  const hasCar = s.evW !== undefined;
  const carW = s.evW ?? 0;
  const direction = flows(s);
  const share = e && solarShare(e);
  const solar = share === null ? null : `${Math.round(share * 100)}% solar`;

  const nodes: NodeProps[] = [
    {
      slot: 'solar', ...at.solar, above: e && kwh(e.produced), below: power(s.pvW),
      words: ['Solar', power(s.pvW), direction.solar === 'idle' ? 'No production' : 'Producing', e && kwh(e.produced)],
    },
    {
      slot: 'grid', ...at.grid, above: power(s.gridW),
      below: e && [{ arrow: 'right', text: kwh(e.imported) }, { arrow: 'left', text: kwh(e.exported) }],
      words: [
        'Grid', power(s.gridW), { toInverter: 'Importing', fromInverter: 'Exporting', idle: 'Not in use' }[direction.grid],
        e && `Imported ${kwh(e.imported)}`, e && `Exported ${kwh(e.exported)}`,
      ],
    },
    {
      slot: 'battery', ...at.battery, above: percent(s.soc), under: power(s.batteryW),
      below: e && [{ arrow: 'down', text: kwh(e.charged) }, { arrow: 'up', text: kwh(e.discharged) }],
      words: [
        'Battery', percent(s.soc), power(s.batteryW),
        { toInverter: 'Discharging', fromInverter: 'Charging', idle: 'Idle' }[direction.battery],
        e && `Charged ${kwh(e.charged)}`, e && `Discharged ${kwh(e.discharged)}`,
      ],
    },
    {
      slot: 'house', ...at.house, above: e && kwh(e.used), below: power(s.loadW), under: solar,
      shares: e && e.used > 0
        ? { solar: e['solar-house'], battery: e['battery-house'], grid: e['grid-house'] }
        : undefined,
      words: ['House', power(s.loadW), hasCar ? 'Car included' : 'In use', e && `Used ${kwh(e.used)}`, solar],
    },
  ];
  if (hasCar) {
    nodes.push({
      slot: 'ev', ...at.ev, above: e && kwh(e.car), below: power(carW),
      words: ['EV charger', power(carW), carW > IDLE_W ? 'Charging' : 'Not charging', e && kwh(e.car)],
    });
  }
  const summary = nodes.map(({ words: [name, ...rest] }) => `${name}: ${rest.filter(Boolean).join(', ')}.`).join(' ');

  return (
    <svg className={size === WIDE ? 'scene' : 'scene compact'} viewBox={`0 4 ${size.width} 634`} role="img" aria-label={summary}>
      {running.map((wire) => <Flow key={`${wire.d}${wire.reverse}`} {...wire} />)}
      {hasCar && <Flow {...carWire} slot="ev" w={carW} reverse={false} />}
      {e && wires.map(({ ends: [a, b], label }) => {
        // Grid and battery feed each other over one wire, so both directions count.
        const total = e[`${a}-${b}` as FlowName] + (e[`${b}-${a}` as FlowName] ?? 0);
        return total >= 0.05 && <text key={`${a}-${b}`} className={a === 'solar' && b === 'battery' ? 'along over' : 'along'} {...label}>{figure(total)}</text>;
      })}
      {nodes.map((n) => <Node key={n.slot} {...n} />)}
    </svg>
  );
}

interface FlowProps {
  slot: string;
  d: string;
  mid: { x: number; y: number; angle: number };
  w: number;
  reverse: boolean;
}

/** One wire: dim at rest, with a moving dot while power runs through it. */
function Flow({ slot, d, mid, w, reverse }: FlowProps) {
  if (w <= IDLE_W) return <path className={`wire c-${slot}`} d={d} />;
  return (
    <g className={`c-${slot}`}>
      <path className="wire active" d={d} />
      <circle className="mover" r="10">
        <animateMotion path={d} dur={`${duration(w)}s`} repeatCount="indefinite" calcMode="linear"
          keyTimes="0;1" keyPoints={reverse ? '1;0' : '0;1'} />
      </circle>
      <path className="arrow" d="M-5-8 5 0-5 8"
        transform={`translate(${mid.x} ${mid.y}) rotate(${mid.angle + (reverse ? 180 : 0)})`} />
    </g>
  );
}

interface Moved {
  arrow: keyof typeof ARROWS;
  text: string;
}

interface NodeProps {
  slot: keyof typeof ICONS;
  x: number;
  y: number;
  /** Over the icon. */
  above: string | null;
  /** Under the icon: a figure, or two totals with the way the energy went. */
  below: string | Moved[] | null;
  /** Outside, under the circle. */
  under?: string | null;
  /** Splits the ring by where the energy came from. */
  shares?: { solar: number; battery: number; grid: number };
  /** Read out by screen readers, name first. On screen the icons, arrows and moving dots say it. */
  words: (string | null)[];
}

function Node({ slot, x, y, above, below, under, shares }: NodeProps) {
  // Two totals need more room than one figure, so the icon is smaller and everything sits higher.
  const two = slot === 'grid' || slot === 'battery';
  const icon = two ? 28 : 42;
  return (
    <g className={`node c-${slot}`}>
      <circle className="edge" cx={x} cy={y} r={RADIUS} />
      {shares && <Ring x={x} y={y} shares={shares} />}
      {above && <text x={x} y={y - (two ? 42 : 32)}>{above}</text>}
      <g className="icon" transform={`translate(${x - icon / 2} ${y - (two ? 36 : 22)}) scale(${icon / 24})`}>{ICONS[slot]}</g>
      {typeof below === 'string' ? <text x={x} y={y + 47}>{below}</text> : below && <Moves x={x} y={y + 20} rows={below} />}
      {under && <text className="under" x={x} y={y + RADIUS + 27}>{under}</text>}
    </g>
  );
}

const ARROW = 22;
/** Drawn width of a total in the scene's own font: SVG cannot centre an arrow and text together by itself. */
const widthOf = (text: string) => [...text].reduce((sum, c) => sum + (c === '.' || c === ' ' ? 5.7 : c === 'W' || c === 'M' ? 19.4 : 12.3), 0);

/** Two totals under each other, each behind an arrow, together centred on `x`. */
function Moves({ x, y, rows }: { x: number; y: number; rows: Moved[] }) {
  const left = x - (ARROW + Math.max(...rows.map((r) => widthOf(r.text)))) / 2;
  return rows.map(({ arrow, text }, i) => (
    <g key={arrow}>
      <g className="move" transform={`translate(${left} ${y + 25 * i - 16})`}>{ARROWS[arrow]}</g>
      <text className="moved" x={left + ARROW} y={y + 25 * i}>{text}</text>
    </g>
  ));
}

function Ring({ x, y, shares }: { x: number; y: number; shares: NonNullable<NodeProps['shares']> }) {
  const all = shares.solar + shares.battery + shares.grid;
  let start = 0;
  return (
    <g transform={`rotate(-90 ${x} ${y})`}>
      <circle className="ring" cx={x} cy={y} r={RADIUS} />
      {(['solar', 'battery', 'grid'] as const).map((from) => {
        const size = (shares[from] / all) * 100;
        const offset = -start;
        start += size;
        return size >= 0.5 && (
          <circle key={from} className={`share c-${from}`} cx={x} cy={y} r={RADIUS} pathLength="100"
            strokeDasharray={`${size > 99 ? 100 : size - 1} 100`} strokeDashoffset={offset} />
        );
      })}
    </g>
  );
}
