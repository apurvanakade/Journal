// A pen stroke's points → the compact path data of its filled outline (see svgPath), via
// perfect-freehand. Shared by the live stroke and the saved one, so lifting the pen changes nothing
// but dropping the predicted points and simplifying the outline.
import { getStrokePoints, getStrokeOutlinePoints } from "./vendor/perfect-freehand.js";

// perfect-freehand's thresholds are in pixels (it skips the last 3 of a stroke, for one), too coarse
// for handwriting a few units tall, so it works at SCALE× and the outline is scaled back.
const SCALE = 4;
// size: the nib, in units. smoothing: the least spacing between outline points, as a fraction of
// size; perfect-freehand's 0.5 leaves ~1.2 units between them, visible as facets on small letters.
// streamline: how far each point is pulled back toward the last (steadier lines, but the line trails
// the pen; the tip itself is drawn at the pen, see outline()).
const FREEHAND = { size: 2.3 * SCALE, thinning: 0.5, smoothing: 0.15, streamline: 0.3 };
// perfect-freehand drops a stroke's first points until it has gone `size` from the start, so each
// letter would begin with a straight segment the nib's width long; this is that distance instead.
const START = 0.3 * SCALE;

// Distance from (x, y) to the segment a–b.
export function dist(x, y, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
  return Math.hypot(ax + t * dx - x, ay + t * dy - y);
}

// Ramer–Douglas–Peucker: drop outline points within a tenth of a unit of the line their neighbours
// make, which more than halves the saved size with no visible change.
function simplify(pts) {
  if (pts.length <= 2) return pts;
  const [ax, ay] = pts[0], [bx, by] = pts.at(-1);
  let far = 0, at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = dist(pts[i][0], pts[i][1], ax, ay, bx, by);
    if (d > far) { far = d; at = i; }
  }
  if (far <= 0.1) return [pts[0], pts.at(-1)];
  return [...simplify(pts.slice(0, at + 1)), ...simplify(pts.slice(at)).slice(1)];
}

// The closed outline as a smooth curve: a quadratic Bézier from each edge's midpoint to the next's,
// bending toward the vertex between, sampled every STEP units. Saved paths stay straight steps (the
// format the server, export and eraser read), only now too fine to show as corners.
const STEP = 0.3;
function curve(pts) {
  const n = pts.length;
  if (n < 3) return pts;
  const out = [];
  for (let i = 0; i < n; i++) {
    const [ax, ay] = pts[(i + n - 1) % n], [cx, cy] = pts[i], [bx, by] = pts[(i + 1) % n];
    const x0 = (ax + cx) / 2, y0 = (ay + cy) / 2, x1 = (cx + bx) / 2, y1 = (cy + by) / 2;
    const k = Math.max(1, Math.ceil((Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy)) / STEP));
    for (let j = 0; j < k; j++) {
      const t = j / k, u = 1 - t;
      out.push([u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1]);
    }
  }
  return out;
}

// Compact path data: an absolute start, then relative steps in tenths (whole tenths, so no rounding
// drift), without leading zeros or spaces before minus signs: "M25.3 60.2l-.9-2.9-1.3-2.8…Z".
function svgPath(pts) {
  const t = pts.map(p => p.map(n => Math.round(n * 10)));
  const num = n => (n < 0 ? "-" : "") + String(Math.abs(n) / 10).replace(/^0\./, ".");
  let d = "";
  for (let i = 1; i < t.length; i++) {
    const dx = t[i][0] - t[i - 1][0], dy = t[i][1] - t[i - 1][1];
    if (!dx && !dy) continue;
    for (const s of [num(dx), num(dy)]) d += (d && s[0] !== "-" ? " " : "") + s;
  }
  return `M${t[0][0] / 10} ${t[0][1] / 10}` + (d && "l" + d) + "Z";
}

// pts: [x, y, pressure] in units. pen: real pressure (a mouse's is simulated from its speed).
// The live stroke is drawn as if it ended at the pen's last point too, so the line reaches the nib
// instead of trailing it; final simplifies the saved outline.
export function outline(pts, pen, final) {
  const scaled = pts.map(([x, y, p]) => [x * SCALE, y * SCALE, p]);
  const points = getStrokePoints(scaled, { ...FREEHAND, size: START, last: true });
  const out = getStrokeOutlinePoints(points, { ...FREEHAND, simulatePressure: !pen, last: true })
    .map(([x, y]) => [x / SCALE, y / SCALE]);
  const smooth = curve(out);
  return svgPath(final ? simplify(smooth) : smooth);
}
