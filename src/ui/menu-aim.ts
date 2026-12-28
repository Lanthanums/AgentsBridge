import type { Point } from "./presentation";

// The near edge of the submenu forms the base, even when it opens to the left.
export function insideMenuTriangle(
  origin: Point,
  point: Point,
  rect: Pick<DOMRectReadOnly, "top" | "right" | "bottom" | "left">,
) {
  const edge = origin.x > rect.right ? rect.right : rect.left;
  if (edge === origin.x) return false;
  const progress = (point.x - origin.x) / (edge - origin.x);
  if (progress <= 0 || progress > 1) return false;
  return (
    point.y >= origin.y + progress * (rect.top - origin.y) &&
    point.y <= origin.y + progress * (rect.bottom - origin.y)
  );
}
