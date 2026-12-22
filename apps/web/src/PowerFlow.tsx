import type { Energy, Sample } from '@batteryflow/contract';
import { flows, IDLE_W, routes, type Flow as FlowName } from '@batteryflow/contract/flow';
import { selfPowered } from './energy.ts';
import { percent, power } from './format.ts';
import { ICONS } from './icons.tsx';

const RADIUS = 44;
const LINE = 17;

// Each wire is drawn in one direction. `mid` is a point on it, with the angle the wire runs at there.
// `label` is where the energy along it is written.
const WIRES = [
  { ends: ['solar', 'battery'], d: 'M190 146V320', mid: { x: 190, y: 272, angle: 90 }, label: { x: 190, y: 303 } },
  { ends: ['grid', 'house'], d: 'M106 234H274', mid: { x: 118, y: 234, angle: 0 }, label: { x: 139, y: 229 } },
  { ends: ['solar', 'grid'], d: 'M164 138V188Q164 208 144 208H98', mid: { x: 118, y: 208, angle: 180 }, label: { x: 139, y: 202 } },
  { ends: ['solar', 'house'], d: 'M216 138V188Q216 208 236 208H282', mid: { x: 262, y: 208, angle: 0 }, label: { x: 243, y: 202 } },
  { ends: ['grid', 'battery'], d: 'M98 260H144Q164 260 164 280V328', mid: { x: 118, y: 260, angle: 0 }, label: { x: 139, y: 277 } },
  { ends: ['battery', 'house'], d: 'M216 328V280Q216 260 236 260H282', mid: { x: 262, y: 260, angle: 0 }, label: { x: 243, y: 277 } },
] as const;
// The charger hangs off the house, so its power is part of what the house uses.
const CAR_WIRE = { d: 'M318 190V146', mid: { x: 318, y: 168, angle: -90 } };

/** Seconds for one trip. Steps, not a formula, so small changes in power do not make the dot jump. */
const duration = (w: number) => (w > 3000 ? 1.5 : w > 1000 ? 2.5 : w > 300 ? 3.5 : 5);
const figure = (v: number) => v.toFixed(v < 100 ? 1 : 0);
const kwh = (v: number) => `${figure(v)} kWh`;

interface Props {
  sample: Sample;
  /** Totals for the chosen period. Null while there is nothing to total. */
  energy: Energy['kwh'] | null;
}

/** The whole system in one picture: live power, who supplies whom, and the energy along every route. */
export function PowerFlow({ sample: s, energy: e }: Props) {
  const live = routes(s);
  const active = WIRES.flatMap((wire) => {
    const [a, b] = wire.ends;
    const route = live.find((r) => (r.from === a && r.to === b) || (r.from === b && r.to === a));
    return route ? [{ ...wire, slot: route.from, w: route.w, reverse: route.from !== a }] : [];
  });

  // A site without a charger does not send evW, and then nothing about a car is shown.
  const hasCar = s.evW !== undefined;
  const carW = s.evW ?? 0;
  const direction = flows(s);
  const own = e && selfPowered(e);

  const nodes: NodeProps[] = [
    {
      slot: 'solar', name: 'Solar', x: 190, y: 102, above: true, live: power(s.pvW),
      state: direction.solar === 'idle' ? 'No production' : 'Producing',
      totals: e ? [kwh(e.produced)] : [],
    },
    {
      slot: 'grid', name: 'Grid', x: 62, y: 234, live: power(s.gridW),
      state: { toInverter: 'Importing', fromInverter: 'Exporting', idle: 'Not in use' }[direction.grid],
      totals: e ? [`Imported ${kwh(e.imported)}`, `Exported ${kwh(e.exported)}`] : [],
    },
    {
      slot: 'battery', name: 'Battery', x: 190, y: 364, live: percent(s.soc), second: power(s.batteryW),
      state: { toInverter: 'Discharging', fromInverter: 'Charging', idle: 'Idle' }[direction.battery],
      totals: e ? [`Charged ${figure(e.charged)} · Discharged ${kwh(e.discharged)}`] : [],
    },
    {
      slot: 'house', name: 'House', x: 318, y: 234, live: power(s.loadW),
      state: hasCar ? 'Car included' : 'In use',
      totals: e ? [`Used ${kwh(e.used)}`, ...(own === null ? [] : [`${Math.round(own * 100)}% self-powered`])] : [],
      shares: e && own !== null
        ? { solar: e['solar-house'], battery: e['battery-house'], grid: e['grid-house'] }
        : undefined,
    },
  ];
  if (hasCar) {
    nodes.push({
      slot: 'ev', name: 'EV charger', x: 318, y: 102, above: true, live: power(carW),
      state: carW > IDLE_W ? 'Charging' : 'Not charging',
      totals: e ? [kwh(e.car)] : [],
    });
  }
  const summary = nodes
    .map((n) => `${n.name}: ${[n.live, n.second, n.state, ...n.totals].filter(Boolean).join(', ')}.`)
    .join(' ');

  return (
    <svg className="scene" viewBox="0 32 380 402" role="img" aria-label={summary}>
      {[...WIRES, ...(hasCar ? [CAR_WIRE] : [])].map(({ d }) => <path key={d} className="wire" d={d} />)}
      {active.map((flow) => <Flow key={`${flow.d}${flow.reverse}`} {...flow} />)}
      {carW > IDLE_W && <Flow {...CAR_WIRE} slot="ev" w={carW} reverse={false} />}
      {e && WIRES.map(({ ends: [a, b], label }) => {
        // Grid and battery feed each other over one wire, so both directions count.
        const total = e[`${a}-${b}` as FlowName] + (e[`${b}-${a}` as FlowName] ?? 0);
        return total >= 0.05 && <text key={`${a}-${b}`} className="along" {...label}>{figure(total)}</text>;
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

function Flow({ slot, d, mid, w, reverse }: FlowProps) {
  return (
    <g className={`c-${slot}`}>
      <path className="wire active" d={d} />
      <circle className="mover" r="5.5">
        <animateMotion path={d} dur={`${duration(w)}s`} repeatCount="indefinite" calcMode="linear"
          keyTimes="0;1" keyPoints={reverse ? '1;0' : '0;1'} />
      </circle>
      <path className="arrow" d="M-4-6 4 0-4 6"
        transform={`translate(${mid.x} ${mid.y}) rotate(${mid.angle + (reverse ? 180 : 0)})`} />
    </g>
  );
}

interface NodeProps {
  slot: keyof typeof ICONS;
  /** Read out by screen readers. On screen the icon stands for it. */
  name: string;
  x: number;
  y: number;
  /** Writes the text above the circle instead of below it. */
  above?: boolean;
  live: string;
  second?: string;
  /** Read out by screen readers. On screen the moving dots show it. */
  state: string;
  totals: string[];
  /** Splits the ring by where the energy came from. */
  shares?: { solar: number; battery: number; grid: number };
}

function Node({ slot, x, y, above, live, second, totals, shares }: NodeProps) {
  const top = above ? y - RADIUS - 10 - LINE * (totals.length - 1) : y + RADIUS + 19;
  return (
    <g className={`node c-${slot}`}>
      <circle cx={x} cy={y} r={RADIUS} />
      {shares && <Ring x={x} y={y} shares={shares} />}
      <g className="icon" transform={`translate(${x - 10} ${y - (second ? 34 : 24)}) scale(${20 / 24})`}>{ICONS[slot]}</g>
      <text className="live" x={x} y={y + (second ? 8 : 18)}>{live}</text>
      {second && <text x={x} y={y + 27}>{second}</text>}
      {totals.map((line, i) => <text key={line} className="total" x={x} y={top + LINE * i}>{line}</text>)}
    </g>
  );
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
