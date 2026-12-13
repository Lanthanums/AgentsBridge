const relative = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });

export function relativeTime(value: string | undefined, now: number) {
  const seconds = Math.floor(Math.max(0, now - Date.parse(value || "")) / 1000);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return "刚刚";
  if (seconds < 3600)
    return relative.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400)
    return relative.format(-Math.floor(seconds / 3600), "hour");
  return relative.format(-Math.floor(seconds / 86400), "day");
}

export function elapsed(p: any, now: number) {
  const started = Date.parse(p.silent_since || p.updated_at || "");
  return Number.isFinite(started)
    ? Math.max(0, Math.floor((now - started) / 1000))
    : 0;
}

export function clockLabel(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

export function fileName(path = "") {
  return path.split(/[\\/]/).pop();
}

export function fileKind(path = "") {
  const ext = path.split(".").at(-1)?.toLowerCase() || "";
  if (/^(png|jpe?g|webp|gif|svg|mp4|mov)$/.test(ext)) return "media";
  if (/^(jsonl?|ya?ml|toml|[jt]sx?|py|css|html|log)$/.test(ext)) return "code";
  if (/^(xlsx?|csv|tsv)$/.test(ext)) return "table";
  if (/^(zip|7z|tar|gz|rar)$/.test(ext)) return "archive";
  return "document";
}

type Point = { x: number; y: number };

export function edgeGeometry(a: Point, b: Point, paired: boolean) {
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
