"""Shared bits for layout jobs.

A layout job reads one JSON object on stdin: {"board": <Copperline board>, "scope": {...}, "settings": {...}, "seed": n}
and writes JSON lines on stdout:
  {"type": "frame", "ops": [...], "replace": bool, "progress": 0..1, "score": {...}, "note": "..."}
  {"type": "result", "ops": [...], "summary": "...", "score": {...}}
Frame ops are what the board shows while the job runs (added to what came before, or replacing it when
"replace" is true). The result's ops become one proposal. Jobs never write the project themselves.
Deterministic for a given input and seed.
"""
from __future__ import annotations

import fnmatch
import json
import math
import pathlib
import sys
from typing import Any, Iterable

VENDOR = pathlib.Path(__file__).resolve().parent / "vendor"
if str(VENDOR) not in sys.path:
    sys.path.insert(0, str(VENDOR))

DEFAULTS = {
    "clearance_mm": 0.2,
    "track_mm": 0.25,
    "via_mm": 0.6,
    "drill_mm": 0.3,
    "hole_to_hole_mm": 0.25,
    "edge_mm": 0.3,
    "grid_mm": 0.1,
}


def read_input() -> dict:
    data = json.load(sys.stdin)
    data.setdefault("scope", {})
    data["settings"] = {**DEFAULTS, **(data.get("settings") or {})}
    data.setdefault("seed", 1)
    return data


def emit(kind: str, **fields: Any) -> None:
    sys.stdout.write(json.dumps({"type": kind, **fields}, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def r4(v: float) -> float:
    return round(v, 4)


# ---- geometry -------------------------------------------------------------------------------------

def rotate(p, deg: float):
    """KiCad's rotation (y down), as Copperline's board reader uses it."""
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return (p[0] * c + p[1] * s, -p[0] * s + p[1] * c)


def seg_point_dist(ax, ay, bx, by, px, py) -> float:
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0.0 if L == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L))
    return math.hypot(ax + t * dx - px, ay + t * dy - py)


def seg_seg_dist(a, b) -> float:
    (ax, ay, bx, by), (cx, cy, dx, dy) = a, b
    if _cross(ax, ay, bx, by, cx, cy, dx, dy):
        return 0.0
    return min(seg_point_dist(ax, ay, bx, by, cx, cy), seg_point_dist(ax, ay, bx, by, dx, dy),
               seg_point_dist(cx, cy, dx, dy, ax, ay), seg_point_dist(cx, cy, dx, dy, bx, by))


def _cross(ax, ay, bx, by, cx, cy, dx, dy) -> bool:
    def o(px, py, qx, qy, rx, ry):
        return (qx - px) * (ry - py) - (qy - py) * (rx - px)
    d1, d2 = o(cx, cy, dx, dy, ax, ay), o(cx, cy, dx, dy, bx, by)
    d3, d4 = o(ax, ay, bx, by, cx, cy), o(ax, ay, bx, by, dx, dy)
    return ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)) and d1 != 0 and d2 != 0 and d3 != 0 and d4 != 0


def pad_box(p) -> tuple[float, float, float, float]:
    """Axis-aligned extent of a pad (its rotation folded in)."""
    w, h = p["w_mm"], p["h_mm"]
    if round(p.get("rot_deg", 0)) % 180 == 90:
        w, h = h, w
    elif round(p.get("rot_deg", 0)) % 90:
        w = h = max(w, h)
    return (p["x_mm"] - w / 2, p["y_mm"] - h / 2, p["x_mm"] + w / 2, p["y_mm"] + h / 2)


def pad_seg_gap(p, seg) -> float:
    """Distance from a segment's centre line to a pad's copper (0 when it touches), with the pad's true shape:
    a circle, an oval (a capsule), a rounded rectangle (KiCad's default 25 % corners) or a rectangle, at any angle."""
    a = math.radians(p.get("rot_deg", 0))
    c, s_ = math.cos(a), math.sin(a)

    def local(x, y):  # into the pad's frame, either turning direction gives the same distances for these symmetric shapes
        dx, dy = x - p["x_mm"], y - p["y_mm"]
        return dx * c - dy * s_, dx * s_ + dy * c

    ax, ay = local(seg[0], seg[1])
    bx, by = local(seg[2], seg[3])
    w, h = p["w_mm"] / 2, p["h_mm"] / 2
    shape = p.get("shape", "rect")
    if shape == "circle":
        return max(0.0, seg_point_dist(ax, ay, bx, by, 0, 0) - w)
    if shape == "oval":
        r = min(w, h)
        core = (-(w - r), 0, w - r, 0) if w >= h else (0, -(h - r), 0, h - r)
        return max(0.0, seg_seg_dist((ax, ay, bx, by), core) - r)
    r = p.get("rr_ratio", 0.25) * 2 * min(w, h) if shape == "roundrect" else 0.0
    iw, ih = w - r, h - r
    box = (-iw, -ih, iw, ih)
    if box_dist(box, ax, ay) == 0 or box_dist(box, bx, by) == 0:
        return 0.0
    edges = [(-iw, -ih, iw, -ih), (iw, -ih, iw, ih), (iw, ih, -iw, ih), (-iw, ih, -iw, -ih)]
    return max(0.0, min(seg_seg_dist((ax, ay, bx, by), e) for e in edges) - r)


def box_dist(b, px, py) -> float:
    dx = max(b[0] - px, 0, px - b[2])
    dy = max(b[1] - py, 0, py - b[3])
    return math.hypot(dx, dy)


def outline_box(board) -> tuple[float, float, float, float]:
    xs = [p for s in board["outline"] for p in (s["a"][0], s["b"][0])]
    ys = [p for s in board["outline"] for p in (s["a"][1], s["b"][1])]
    if not xs:
        pts = [q for f in board["footprints"] for q in f["courtyard"]]
        xs, ys = [q[0] for q in pts], [q[1] for q in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def inside_outline(board, x: float, y: float) -> bool:
    """Even-odd rule over the Edge.Cuts segments (in any order)."""
    inside = False
    for s in board["outline"]:
        (ax, ay), (bx, by) = s["a"], s["b"]
        if (ay > y) != (by > y) and x < ax + (y - ay) * (bx - ax) / (by - ay):
            inside = not inside
    return inside


def pad_layers(p) -> set[str]:
    ls = set(p.get("layers") or [])
    if "*.Cu" in ls or p.get("drill_mm"):
        return {"F.Cu", "B.Cu"}
    return {l for l in ls if l in ("F.Cu", "B.Cu")}


def plane_nets(board) -> set[str]:
    """Nets with a copper pour: the pour connects them, so the router leaves them alone."""
    return {z["net"] for z in board.get("zones", []) if z.get("net") and not z.get("keepout")}


# ---- connectivity ---------------------------------------------------------------------------------

class UF:
    def __init__(self):
        self.p: dict = {}

    def find(self, a):
        self.p.setdefault(a, a)
        while self.p[a] != a:
            self.p[a] = self.p[self.p[a]]
            a = self.p[a]
        return a

    def union(self, a, b):
        self.p[self.find(a)] = self.find(b)


def pad_key(f, k: int) -> str:
    """A name for the k-th pad of a footprint: REF.NUMBER, with the pad's place when the number repeats (a switch's
    two pads 2 are separate copper to KiCad unless the footprint makes them jumpers)."""
    p = f["pads"][k]
    same = [i for i, q in enumerate(f["pads"]) if q["number"] == p["number"]]
    return f"{f['ref']}.{p['number']}" + (f"#{same.index(k) + 1}" if len(same) > 1 else "")


def wires(board, track_ids: set) -> tuple[set, set]:
    """The wires the given tracks belong to: walked end to end along their net's tracks and vias, stopping at a pad
    or at a junction (an end that meets two or more other pieces). Ripping a wire whole leaves no stub behind,
    and ripping only up to a junction leaves the rest of the net as it was."""
    by_uuid = {t["uuid"]: t for t in board["tracks"]}
    ends = lambda t: ((t["x1_mm"], t["y1_mm"]), (t["x2_mm"], t["y2_mm"]))
    seg = lambda t: (t["x1_mm"], t["y1_mm"], t["x2_mm"], t["y2_mm"])
    pads = [p for f in board["footprints"] for p in f["pads"]]

    def on_pad(net, layer, x, y):
        return any(p["net"] == net and layer in pad_layers(p) and pad_seg_gap(p, (x, y, x, y)) == 0 for p in pads)

    def at(t, x, y):
        """Other pieces of t's net touching the point (x, y) of t."""
        tol = t["width_mm"] / 2
        ts = [u for u in board["tracks"] if u is not t and u["net"] == t["net"] and u["layer"] == t["layer"]
              and seg_point_dist(*seg(u), x, y) <= tol + u["width_mm"] / 2 - 1e-9]
        vs = [v for v in board["vias"] if v["net"] == t["net"] and math.hypot(x - v["x_mm"], y - v["y_mm"]) <= v["size_mm"] / 2]
        return ts, vs

    out_t, out_v = set(), set()
    todo = [by_uuid[u] for u in track_ids if u in by_uuid]
    while todo:
        t = todo.pop()
        if t["uuid"] in out_t:
            continue
        out_t.add(t["uuid"])
        # Tracks that end on t's middle lose their anchor with it.
        todo += [u for u in board["tracks"] if u is not t and u["net"] == t["net"] and u["layer"] == t["layer"] and u["uuid"] not in out_t
                 and any(seg_point_dist(*seg(t), x, y) <= t["width_mm"] / 2 and min(math.hypot(x - ex, y - ey) for ex, ey in ends(t)) > t["width_mm"] / 2
                         for x, y in ends(u))]
        for x, y in ends(t):
            if on_pad(t["net"], t["layer"], x, y):
                continue
            ts, vs = at(t, x, y)
            if len(ts) + len(vs) != 1:
                continue  # a loose end, or a junction
            if ts:
                todo.append(ts[0])
                continue
            v = vs[0]
            joined = [u for u in board["tracks"] if u is not t and u["net"] == v["net"]
                      and any(math.hypot(ex - v["x_mm"], ey - v["y_mm"]) <= v["size_mm"] / 2 for ex, ey in ends(u))]
            if len(joined) <= 1:
                out_v.add(v["uuid"])
                todo += joined
    return out_t, out_v


def islands(board, net: str, tracks=None, vias=None) -> list[list[tuple[str, dict]]]:
    """The pads of a net grouped by what already connects them (tracks, vias, touching pads)."""
    tracks = board["tracks"] if tracks is None else tracks
    vias = board["vias"] if vias is None else vias
    pads = [(pad_key(f, k), p) for f in board["footprints"] for k, p in enumerate(f["pads"]) if p["net"] == net]
    ts = [t for t in tracks if t["net"] == net]
    vs = [v for v in vias if v["net"] == net]
    uf = UF()
    nodes = [("pad", k) for k, _ in pads] + [("t", t["uuid"]) for t in ts] + [("v", v["uuid"]) for v in vs]
    for n in nodes:
        uf.find(n)
    ends = lambda t: ((t["x1_mm"], t["y1_mm"]), (t["x2_mm"], t["y2_mm"]))
    for k, p in pads:
        b = pad_box(p)
        ls = pad_layers(p)
        for t in ts:
            if t["layer"] in ls and any(box_dist(b, x, y) <= t["width_mm"] / 2 for x, y in ends(t)):
                uf.union(("pad", k), ("t", t["uuid"]))
        for v in vs:
            if box_dist(b, v["x_mm"], v["y_mm"]) <= v["size_mm"] / 2:
                uf.union(("pad", k), ("v", v["uuid"]))
    for i, t in enumerate(ts):
        seg = (t["x1_mm"], t["y1_mm"], t["x2_mm"], t["y2_mm"])
        for u in ts[i + 1:]:
            if u["layer"] == t["layer"]:
                for x, y in ends(u):
                    if seg_point_dist(*seg, x, y) <= (t["width_mm"] + u["width_mm"]) / 4:
                        uf.union(("t", t["uuid"]), ("t", u["uuid"]))
                        break
                else:
                    for x, y in ends(t):
                        if seg_point_dist(u["x1_mm"], u["y1_mm"], u["x2_mm"], u["y2_mm"], x, y) <= (t["width_mm"] + u["width_mm"]) / 4:
                            uf.union(("t", t["uuid"]), ("t", u["uuid"]))
                            break
        for v in vs:
            if seg_point_dist(*seg, v["x_mm"], v["y_mm"]) <= v["size_mm"] / 2:
                uf.union(("t", t["uuid"]), ("v", v["uuid"]))
    groups: dict = {}
    for k, p in pads:
        groups.setdefault(uf.find(("pad", k)), []).append((k, p))
    return sorted(groups.values(), key=lambda g: g[0][0])


def open_pairs(board, net: str, tracks=None, vias=None) -> list[tuple[float, tuple, tuple]]:
    """The connections still to make on a net: a spanning tree over its islands, nearest pads first."""
    isl = islands(board, net, tracks, vias)
    if len(isl) < 2:
        return []
    edges = []
    for i in range(len(isl)):
        for j in range(i + 1, len(isl)):
            best = min(((math.hypot(a["x_mm"] - b["x_mm"], a["y_mm"] - b["y_mm"]), ka, kb, a, b)
                        for ka, a in isl[i] for kb, b in isl[j]), key=lambda e: (e[0], e[1], e[2]))
            edges.append((best[0], i, j, (best[1], best[3]), (best[2], best[4])))
    uf = UF()
    out = []
    for d, i, j, a, b in sorted(edges, key=lambda e: (e[0], e[1], e[2])):
        if uf.find(i) != uf.find(j):
            uf.union(i, j)
            out.append((d, a, b))
    return out


def track_op(t: dict) -> dict:
    return {"kind": "add_track", **{k: t[k] for k in ("x1_mm", "y1_mm", "x2_mm", "y2_mm", "width_mm", "layer", "net")}}


def as_list(v: Iterable | None) -> list:
    return list(v) if v else []


def net_rule(s: dict, net) -> dict:
    """Track width, via and clearance for a net from the project's net classes (settings.netclasses and
    settings.patterns, read from the .kicad_pro), falling back to the job's defaults. Copper with no net is in
    the Default class, as KiCad has it."""
    classes = s.get("netclasses") or {}
    name = next((p["netclass"] for p in s.get("patterns") or [] if net and fnmatch.fnmatchcase(net, p["pattern"])), "Default")
    c = classes.get(name) or classes.get("Default") or {}
    return {"track_mm": c.get("track_width") or s["track_mm"], "via_mm": c.get("via_diameter") or s["via_mm"],
            "drill_mm": c.get("via_drill") or s["drill_mm"], "clearance_mm": c.get("clearance") or s["clearance_mm"]}


def pair_clearance(s: dict, a, b) -> float:
    """The clearance KiCad's DRC asks between copper of nets a and b: the larger of their two classes'."""
    return max(net_rule(s, a)["clearance_mm"], net_rule(s, b)["clearance_mm"])
