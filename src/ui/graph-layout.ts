import { placeMessageChips } from "./chip-layout.ts";
import { hasMessageRoute, type messageGraph, type Point, type StageSize } from "./presentation.ts";
import type { Message } from "./note-model";

const avatarOffset = 24;
const topRow = [18, 50, 82].map((x) => ({ x, y: 28 }));
const placements: Readonly<Partial<Record<number, Point[]>>> = {
  1: [{ x: 50, y: 50 }],
  2: [{ x: 27, y: 53 }, { x: 73, y: 53 }],
  3: [{ x: 50, y: 25 }, { x: 27, y: 72 }, { x: 73, y: 72 }],
  4: [{ x: 28, y: 28 }, { x: 72, y: 28 }, { x: 28, y: 72 }, { x: 72, y: 72 }],
  5: [...topRow, { x: 28, y: 72 }, { x: 72, y: 72 }],
  6: [...topRow, ...[18, 50, 82].map((x) => ({ x, y: 72 }))],
};

function position(count: number, index: number) {
  const preset = placements[count]?.[index];
  if (preset) return preset;
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
  return { x: 50 + 30 * Math.cos(angle), y: 50 + 30 * Math.sin(angle) };
}

function edgeGeometry(a: Point, b: Point, paired: boolean) {
  // Approach the upper avatar from its side so lines and arrowheads clear
  // the name and two lines of status below it, including on a return route.
  if (Math.abs(a.y - b.y) > 80) {
    const down = a.y < b.y;
    const top = down ? a : b;
    const bottom = down ? b : a;
    const offset = bottom.x - top.x;
    const side = Math.sign(offset) || (paired && !down ? -1 : 1);
    const lane = paired && offset ? (down ? 16 : -16) : 0;
    const bendX =
      top.x + side * (Math.max(108, Math.abs(offset) * 0.6) + lane * 1.5);
    const start = { x: top.x + side * 36, y: top.y - lane / 2 };
    const end =
      Math.abs(offset) < 64
        ? { x: bottom.x + side * 36, y: bottom.y }
        : { x: bottom.x - side * (lane < 0 ? 24 : 0), y: bottom.y - 36 };
    const wide = Math.abs(offset) > 156 && !paired;
    if (wide) {
      start.y += 32;
      end.x -= side * 36;
      end.y += 36;
    }
    const points = [
      start,
      { x: bendX, y: start.y },
      { x: bendX, y: end.y },
      end,
    ];
    if (!down) points.reverse();
    const [first, ...rest] = points.map((p) => p.x + " " + p.y);
    return {
      path: "M " + first + " C " + rest.join(" "),
      labelX: wide
        ? (bendX + end.x) / 2
        : (start.x + end.x + 6 * bendX) / 8,
      labelY: wide ? end.y - 12 : (start.y + end.y) / 2,
    };
  }
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const dx = (b.x - a.x) / length;
  const dy = (b.y - a.y) / length;
  const inset = Math.min(40, length / 3);
  const lane = paired ? 12 : 0;
  const bow = Math.min(32, length * 0.16);
  const start = {
    x: a.x + dx * inset - dy * lane,
    y: a.y + dy * inset + dx * lane,
  };
  const end = {
    x: b.x - dx * inset - dy * lane,
    y: b.y - dy * inset + dx * lane,
  };
  const control = {
    x: (start.x + end.x) / 2 - dy * bow,
    y: (start.y + end.y) / 2 + dx * bow,
  };
  return {
    path: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`,
    labelX: (start.x + 2 * control.x + end.x) / 4,
    labelY: (start.y + 2 * control.y + end.y) / 4,
  };
}

export function layoutGraph(
  graph: ReturnType<typeof messageGraph>,
  stage: StageSize,
  open?: Message,
) {
  const centers = new Map<string, Point>();
  const nodes = graph.nodes.map((participant, index) => {
    const { x, y } = position(graph.nodes.length, index);
    const center = { x: (x * stage.width) / 100, y: (y * stage.height) / 100 - avatarOffset };
    centers.set(participant.agent, center);
    const style = { left: `${x}%`, top: `calc(${y}% - ${avatarOffset}px)` };
    return { participant, center, style };
  });

  const edges = [];
  if (stage.width && stage.height) {
    for (const m of graph.routes) {
      const a = centers.get(m.from);
      const b = centers.get(m.to);
      if (!a || !b) continue;
      edges.push({
        m,
        kind: m.type === "result" ? "receipt" : "request",
        ...edgeGeometry(a, b, graph.hasRoute(m.to, m.from)),
      });
    }
  }
  // Keep the open message on its original route even after newer messages arrive.
  const visible = edges.slice(-6);
  if (open && hasMessageRoute(open) && !visible.some(({ m }) => m.seq === open.seq)) {
    const related = edges.find(({ m }) => m.from === open.from && m.to === open.to);
    if (related) {
      const index = visible.indexOf(related);
      visible.splice(index < 0 ? 0 : index, 1, { ...related, m: open });
    }
  }
  return { nodes, centers, edges, chips: placeMessageChips(visible, centers.values(), stage) };
}
