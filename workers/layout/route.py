"""Route open connections with a grid maze router (A*) on F.Cu and B.Cu, streaming each route as it lands.

Ported from Talos `maze_route.py` (the repair pass after Freerouting) and widened to route whole nets:
- The board is a grid (default 0.1 mm), one per track width and clearance of the nets being routed. A cell
  belongs to the one net whose copper is within clearance plus half a track of it, the clearance being the
  larger of the two nets' classes' (KiCad's rule); a cell two nets reach, the board edge and keep-outs are walls.
- A net is routed at its class's track width or not at all: what cannot be made at width stays open and is
  reported (never necked down; KiCad's DRC does not check class widths, so nothing else would catch it).
- Each open connection (a spanning tree over a net's islands, nearest pads first) is searched with A* in a
  window around it that grows when it fails: 8 directions, a cost for turning, a via to change layer where a
  via fits. Shortest connections go first; each new route is a wall for the nets after it.
- Nets with a copper pour are left to the pour. Locked parts' copper is never ripped up.
- No via in or touching an SMD pad, of any net: the fab's vias are tented, not filled, so a via there wicks solder.
- The short off-grid pieces that join a route's grid ends to the pad centres are checked against the copper
  itself (the grid only knows cell centres); where one would break clearance the route ends on the pad off
  centre, or stays open.
- Repair (--repair): rip up each track in a clearance violation and route what that leaves open.

Scope: {"nets": [...]} routes those nets, {"refs": [...]} the nets of those parts, nothing routes every net.
{"rip_up": true} deletes the nets' tracks and vias first, so they are routed from scratch.

General-purpose and greedy: a connectivity-correct first pass, not a reviewed layout (no impedance or
length matching, no differential pairs). The studio runs DRC on the result before it is proposed.
"""
from __future__ import annotations

import heapq
import math
import os
import sys
import time
from array import array

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from layoutlib import (as_list, wires, net_rule, box_dist, emit, inside_outline, open_pairs, outline_box, pad_box, pad_layers,
                    pad_seg_gap, pair_clearance, plane_nets, r4, read_input, seg_point_dist, seg_seg_dist, track_op)

LAYERS = ("F.Cu", "B.Cu")
DIRS = ((1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1))
TURN_COST = 0.6
VIA_COST = 30.0  # in grid steps: prefer staying on a layer
WINDOWS_MM = (3.0, 10.0)
MAX_EXPANSIONS = 150_000
EPS_MM = 1e-6  # a track edge exactly at the clearance is legal (KiCad flags only less), whatever the float noise
VIA_PAD_WEB_MM = 0.05  # a via's copper stays this far outside any SMD pad (vias are tented, never filled: no via in a pad)


PAD_HOLE = "\0pad"  # a part's hole: no via's net matches it


class Grid:
    def __init__(self, board: dict, s: dict, nets: list[str], skip_tracks: set[str], skip_vias: set[str]):
        self.s = s
        self.g = g = s["grid_mm"]
        x0, y0, x1, y1 = outline_box(board)
        self.x0, self.y0 = x0, y0
        self.nx, self.ny = int((x1 - x0) / g) + 1, int((y1 - y0) / g) + 1
        self.half = s["track_mm"] / 2
        self.cl = s["clearance_mm"]  # the clearance of the nets this grid routes
        self.reach = self.cl + self.half
        self._net_cl: dict = {}
        self.nets = list(nets)
        self.net_id = {n: i + 1 for i, n in enumerate(nets)}
        self.own = {L: array("i", bytes(4 * self.nx * self.ny)) for L in LAYERS}
        self._edges(board)
        for f in board["footprints"]:
            for p in f["pads"]:
                b = pad_box(p)
                for L in pad_layers(p):
                    self.claim_box(L, p["net"], b, self.reach_for(p["net"]))
        for t in board["tracks"]:
            if t["uuid"] not in skip_tracks and t["layer"] in LAYERS:
                self.claim_seg(t["layer"], t["net"], (t["x1_mm"], t["y1_mm"], t["x2_mm"], t["y2_mm"]), t["width_mm"] / 2 + self.reach_for(t["net"]))
        for v in board["vias"]:
            if v["uuid"] not in skip_vias:
                for L in LAYERS:
                    self.claim_disc(L, v["net"], v["x_mm"], v["y_mm"], v["size_mm"] / 2 + self.reach_for(v["net"]))
        # Keep-outs: KiCad forbids any part of an item inside, so a track's centre keeps half its width away,
        # and a via's centre its radius (on every layer it passes through).
        self.no_via = set()
        # Every drilled hole, bucketed by millimetre: a new via keeps hole-to-hole spacing from all of them,
        # and one exactly on a via of its own net is that via.
        self.holes: dict = {}
        for v in board["vias"]:
            if v["uuid"] not in skip_vias:
                self.add_hole(v["x_mm"], v["y_mm"], v.get("drill_mm", s["drill_mm"]), v["net"])
        # Parts' drilled holes too (pins and unplated pegs): never shared with a via, whatever their net.
        # SMD pads (no hole), bucketed by millimetre: no via goes in or against one, its own net's included.
        self.smd: dict = {}
        self.max_smd = 0.0
        for f in board["footprints"]:
            for p in f["pads"]:
                if p.get("drill_mm"):
                    self.add_hole(p["x_mm"], p["y_mm"], p["drill_mm"], PAD_HOLE)
                elif pad_layers(p):
                    self.smd.setdefault((int(p["x_mm"]), int(p["y_mm"])), []).append(p)
                    self.max_smd = max(self.max_smd, max(p["w_mm"], p["h_mm"]))
        for z in board.get("zones", []):
            ko = z.get("keepout")
            if not ko:
                continue
            if not ko.get("tracks", True):
                for L in z.get("layers") or [z["layer"]]:
                    if L in LAYERS:
                        for idx in self._poly_cells(z["outline"], self.half + 0.01):
                            self.own[L][idx] = -1
            if not ko.get("vias", True):
                self.no_via.update(self._poly_cells(z["outline"], self.s["via_mm"] / 2 + 0.01))

    def reach_for(self, net) -> float:
        """How far a track centre of this grid stays from copper of net: the pair's clearance plus half a track."""
        if net not in self._net_cl:
            self._net_cl[net] = net_rule(self.s, net)["clearance_mm"]
        return max(self.cl, self._net_cl[net]) + self.half

    # ---- cells -------------------------------------------------------------------------------------
    def cell(self, x, y):
        return min(self.nx - 1, max(0, round((x - self.x0) / self.g))), min(self.ny - 1, max(0, round((y - self.y0) / self.g)))

    def xy(self, i, j):
        return (r4(self.x0 + i * self.g), r4(self.y0 + j * self.g))

    def _set(self, L, idx, nid):
        o = self.own[L]
        v = o[idx]
        if v == 0:
            o[idx] = nid
        elif v > 0 and v != nid:
            o[idx] = -2

    def _cells(self, bx0, by0, bx1, by1):
        g = self.g
        i0, j0 = max(0, int((bx0 - self.x0) / g)), max(0, int((by0 - self.y0) / g))
        i1, j1 = min(self.nx - 1, int((bx1 - self.x0) / g) + 1), min(self.ny - 1, int((by1 - self.y0) / g) + 1)
        for j in range(j0, j1 + 1):
            y = self.y0 + j * g
            for i in range(i0, i1 + 1):
                yield i, j, self.x0 + i * g, y

    def _nid(self, net):
        return self.net_id.get(net, -2) if net else -2  # unnamed copper (no net) is a wall

    def claim_box(self, L, net, b, r):
        nid = self._nid(net)
        for i, j, x, y in self._cells(b[0] - r, b[1] - r, b[2] + r, b[3] + r):
            if box_dist(b, x, y) < r - EPS_MM:
                self._set(L, j * self.nx + i, nid)

    def claim_seg(self, L, net, seg, r):
        nid = self._nid(net)
        ax, ay, bx, by = seg
        for i, j, x, y in self._cells(min(ax, bx) - r, min(ay, by) - r, max(ax, bx) + r, max(ay, by) + r):
            if seg_point_dist(ax, ay, bx, by, x, y) < r - EPS_MM:
                self._set(L, j * self.nx + i, nid)

    def claim_disc(self, L, net, cx, cy, r):
        nid = self._nid(net)
        for i, j, x, y in self._cells(cx - r, cy - r, cx + r, cy + r):
            if math.hypot(x - cx, y - cy) < r - EPS_MM:
                self._set(L, j * self.nx + i, nid)

    def _edges(self, board):
        """Outside the outline, and within the edge clearance of it, is a wall on both layers."""
        segs = board["outline"]
        for j in range(self.ny):
            y = self.y0 + j * self.g
            for i in range(self.nx):
                if not inside_outline(board, self.x0 + i * self.g, y + 1e-7):
                    for L in LAYERS:
                        self.own[L][j * self.nx + i] = -1
        r = self.s["edge_mm"] + self.half
        for s in segs:
            (ax, ay), (bx, by) = s["a"], s["b"]
            for i, j, x, y in self._cells(min(ax, bx) - r, min(ay, by) - r, max(ax, bx) + r, max(ay, by) + r):
                if seg_point_dist(ax, ay, bx, by, x, y) <= r:
                    for L in LAYERS:
                        self.own[L][j * self.nx + i] = -1

    def _poly_cells(self, pts, grow):
        """Cells inside a polygon or within grow of its edges."""
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        poly = [{"a": pts[k], "b": pts[(k + 1) % len(pts)]} for k in range(len(pts))]
        for i, j, x, y in self._cells(min(xs) - grow, min(ys) - grow, max(xs) + grow, max(ys) + grow):
            if inside_outline({"outline": poly}, x, y + 1e-7) or any(
                    seg_point_dist(e["a"][0], e["a"][1], e["b"][0], e["b"][1], x, y) <= grow for e in poly):
                yield j * self.nx + i

    # ---- search ------------------------------------------------------------------------------------
    def add_hole(self, x, y, drill, net):
        self.holes.setdefault((int(x), int(y)), []).append((x, y, drill, net))
        self.max_drill = max(getattr(self, "max_drill", 0.0), drill)

    def via_at(self, x, y, net) -> bool:
        return any(abs(hx - x) < 1e-6 and abs(hy - y) < 1e-6 and hn == net for hx, hy, _, hn in self.holes.get((int(x), int(y)), []))

    def via_fits(self, i, j, nid) -> bool:
        if j * self.nx + i in self.no_via:
            return False
        x, y = self.xy(i, j)
        gap = self.s.get("hole_to_hole_mm", 0.25)
        net = self.nets[nid - 1] if 0 < nid <= len(self.nets) else None
        # Holes sit in 1 mm buckets: look as far out as the biggest hole on the board can conflict.
        r = math.ceil((getattr(self, "max_drill", 0.0) + self.s["drill_mm"]) / 2 + gap)
        for bx in range(int(x) - r, int(x) + r + 1):
            for by in range(int(y) - r, int(y) + r + 1):
                for hx, hy, hd, hn in self.holes.get((bx, by), ()):
                    d = math.hypot(hx - x, hy - y)
                    if d < 1e-6:
                        return hn == net  # the same via, reused; another net's hole is never shared
                    if d < (hd + self.s["drill_mm"]) / 2 + gap:
                        return False
        vr = self.s["via_mm"] / 2 + VIA_PAD_WEB_MM
        r = math.ceil(self.max_smd / 2 + vr)
        for bx in range(int(x) - r, int(x) + r + 1):
            for by in range(int(y) - r, int(y) + r + 1):
                for p in self.smd.get((bx, by), ()):
                    if pad_seg_gap(p, (x, y, x, y)) < vr - EPS_MM:
                        return False
        k = math.ceil((self.s["via_mm"] / 2 - self.half) / self.g)
        for L in LAYERS:
            o = self.own[L]
            for dj in range(-k, k + 1):
                jj = j + dj
                if jj < 0 or jj >= self.ny:
                    return False
                for di in range(-k, k + 1):
                    ii = i + di
                    if ii < 0 or ii >= self.nx:
                        return False
                    v = o[jj * self.nx + ii]
                    if v != 0 and v != nid:
                        return False
        return True

    def search(self, nid, a, b, margin):
        """A* from pad a to pad b ((x, y, layers)) inside a window; a list of (i, j, layer) or None.

        One state per cell and layer (the first time a cell is closed it stays closed), a cost for turning
        carried with each open entry, and a slightly weighted heuristic: fast, close to shortest.
        """
        (ai, aj), (bi, bj) = self.cell(a[0], a[1]), self.cell(b[0], b[1])
        m = int(margin / self.g)
        wi0, wi1 = max(0, min(ai, bi) - m), min(self.nx - 1, max(ai, bi) + m)
        wj0, wj1 = max(0, min(aj, bj) - m), min(self.ny - 1, max(aj, bj) + m)
        nx, size = self.nx, self.nx * self.ny
        own = [self.own[L] for L in LAYERS]
        goal = bj * nx + bi
        goal_layers = {li for li, L in enumerate(LAYERS) if L in b[2]}
        W = 1.2
        limit = max(MAX_EXPANSIONS, (wi1 - wi0 + 1) * (wj1 - wj0 + 1))  # up to every cell of the window on one layer

        def h(i, j):
            di, dj = abs(i - bi), abs(j - bj)
            return W * (max(di, dj) + 0.4142 * min(di, dj))

        closed = bytearray(2 * size)
        via_ok = bytearray(size)  # 0 unknown, 1 fits, 2 does not
        came: dict = {}
        heap = []
        start = aj * nx + ai
        for li, L in enumerate(LAYERS):
            if L in a[2]:
                heapq.heappush(heap, (h(ai, aj), 0.0, start, li, -1, -1))
        seen = 0
        while heap:
            f, gc, idx, li, d, parent = heapq.heappop(heap)
            key = li * size + idx
            if closed[key]:
                continue
            closed[key] = 1
            came[key] = parent
            if idx == goal and li in goal_layers:
                path = []
                while key != -1:
                    path.append((key % size % nx, key % size // nx, LAYERS[key // size]))
                    key = came[key]
                return path[::-1]
            seen += 1
            if seen > limit:
                return None
            i, j = idx % nx, idx // nx
            o = own[li]
            for k, (di, dj) in enumerate(DIRS):
                ii, jj = i + di, j + dj
                if ii < wi0 or ii > wi1 or jj < wj0 or jj > wj1:
                    continue
                n = jj * nx + ii
                v = o[n]
                if (v != 0 and v != nid) or closed[li * size + n]:
                    continue
                if di and dj:
                    v1, v2 = o[j * nx + ii], o[jj * nx + i]
                    if (v1 != 0 and v1 != nid) or (v2 != 0 and v2 != nid):
                        continue  # no cutting a corner past someone else's copper
                c = gc + (1.4142 if di and dj else 1.0) + (TURN_COST if d >= 0 and d != k else 0.0)
                heapq.heappush(heap, (c + h(ii, jj), c, n, li, k, key))
            ot = 1 - li
            v = own[ot][idx]
            if (v == 0 or v == nid) and not closed[ot * size + idx]:
                if not via_ok[idx]:
                    via_ok[idx] = 1 if self.via_fits(i, j, nid) else 2
                if via_ok[idx] == 1:
                    c = gc + VIA_COST
                    heapq.heappush(heap, (c + h(i, j), c, idx, ot, -1, key))
        return None


class Copper:
    """Every piece of copper by 2 mm bucket, to check exactly what the grid rounds: the pieces from a route's
    grid ends onto the pad centres."""

    B = 2.0

    def __init__(self, board, s):
        self.s = s
        self.buckets: dict = {}
        self._cl: dict = {}
        self.margin = max([c.get("clearance") or 0 for c in (s.get("netclasses") or {}).values()] + [s["clearance_mm"]]) + 0.1
        for f in board["footprints"]:
            for p in f["pads"]:
                self._put(("pad", p, pad_layers(p)), pad_box(p))
        for v in board["vias"]:
            self.add({"kind": "add_via", **v})
        for t in board["tracks"]:
            self.add({"kind": "add_track", **t})

    def _put(self, item, b):
        B = self.B
        for bi in range(int(b[0] // B), int(b[2] // B) + 1):
            for bj in range(int(b[1] // B), int(b[3] // B) + 1):
                self.buckets.setdefault((bi, bj), []).append(item)

    def add(self, o):
        if o["kind"] == "add_via":
            r = o["size_mm"] / 2
            self._put(("via", o, set(LAYERS)), (o["x_mm"] - r, o["y_mm"] - r, o["x_mm"] + r, o["y_mm"] + r))
        elif o["kind"] == "add_track" and o["layer"] in LAYERS:
            w = o["width_mm"] / 2
            self._put(("track", o, {o["layer"]}), (min(o["x1_mm"], o["x2_mm"]) - w, min(o["y1_mm"], o["y2_mm"]) - w,
                                                 max(o["x1_mm"], o["x2_mm"]) + w, max(o["y1_mm"], o["y2_mm"]) + w))

    def clear(self, seg, width_mm, layer, net) -> bool:
        """True when a track (seg, width, layer, net) keeps the pair's clearance from every other net's copper."""
        w = width_mm / 2
        m = w + self.margin
        B = self.B
        seen = set()
        for bi in range(int((min(seg[0], seg[2]) - m) // B), int((max(seg[0], seg[2]) + m) // B) + 1):
            for bj in range(int((min(seg[1], seg[3]) - m) // B), int((max(seg[1], seg[3]) + m) // B) + 1):
                for kind, o, ls in self.buckets.get((bi, bj), ()):
                    if id(o) in seen or o["net"] == net or layer not in ls or (not o["net"] and kind != "pad"):
                        continue
                    seen.add(id(o))
                    if kind == "pad":
                        gap = pad_seg_gap(o, seg) - w
                    elif kind == "via":
                        gap = seg_point_dist(*seg, o["x_mm"], o["y_mm"]) - o["size_mm"] / 2 - w
                    else:
                        gap = seg_seg_dist(seg, (o["x1_mm"], o["y1_mm"], o["x2_mm"], o["y2_mm"])) - w - o["width_mm"] / 2
                    key = (net, o["net"])
                    if key not in self._cl:
                        self._cl[key] = pair_clearance(self.s, net, o["net"]) - EPS_MM
                    if gap < self._cl[key]:
                        return False
        return True


def path_items(grid: Grid, path, net, a, b, copper: Copper | None = None, pads=(None, None)):
    """Grid path to tracks and vias: straight runs merged, ends joined to the pad centres.

    With copper (the board's copper as it stands), each join is checked: the end segment bent onto the centre if
    that keeps clearance, else a short separate piece from the grid end to the centre, else the route ends where
    the grid has it if that is on the pad's copper (pads: the two pads); otherwise None (the connection stays open).
    """
    s = grid.s
    tracks, vias = [], []
    run = [path[0]]

    def flush(run):
        pts = [grid.xy(i, j) for i, j, _ in run]
        if len(run) == 1:
            return
        keep = [pts[0]]
        for k in range(1, len(pts) - 1):
            (x0, y0), (x1, y1), (x2, y2) = keep[-1], pts[k], pts[k + 1]
            if abs((x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1)) > 1e-9:
                keep.append(pts[k])
        keep.append(pts[-1])
        for (x1, y1), (x2, y2) in zip(keep, keep[1:]):
            tracks.append({"x1_mm": x1, "y1_mm": y1, "x2_mm": x2, "y2_mm": y2, "width_mm": s["track_mm"], "layer": run[0][2], "net": net})

    for st in path[1:]:
        if st[2] != run[-1][2]:
            flush(run)
            x, y = grid.xy(st[0], st[1])
            if not grid.via_at(x, y, net):  # a via of this net already there is used as it is
                vias.append({"x_mm": x, "y_mm": y, "size_mm": s["via_mm"], "drill_mm": s["drill_mm"], "net": net})
            run = [st]
        else:
            run.append(st)
    flush(run)

    def ok(t):
        return copper is None or copper.clear((t["x1_mm"], t["y1_mm"], t["x2_mm"], t["y2_mm"]), t["width_mm"], t["layer"], net)

    def join(t, end, c, pad):
        """Join track t's end ("1" or "2") to the pad centre c; the pieces to add, or None when no join is legal."""
        xk, yk = f"x{end}_mm", f"y{end}_mm"
        gx, gy = t[xk], t[yk]
        cx, cy = r4(c[0]), r4(c[1])
        if (gx, gy) == (cx, cy):
            return []
        bent = {**t, xk: cx, yk: cy}
        if ok(bent):
            t[xk], t[yk] = cx, cy
            return []
        piece = {**t, "x1_mm": gx, "y1_mm": gy, "x2_mm": cx, "y2_mm": cy}
        if ok(piece):
            return [piece]
        if pad is not None and pad_seg_gap(pad, (gx, gy, gx, gy)) == 0:
            return []  # the grid end is on the pad's copper: connected, off centre
        return None

    if tracks:
        first, last = tracks[0], tracks[-1]
        pa = join(first, "1", a, pads[0])
        pb = join(last, "2", b, pads[1])
        if pa is None or pb is None:
            return None
        tracks = pa + tracks + pb
    else:  # the pads touch, or only a via between them
        L = path[0][2]
        t = {"x1_mm": r4(a[0]), "y1_mm": r4(a[1]), "x2_mm": r4(b[0]), "y2_mm": r4(b[1]), "width_mm": s["track_mm"], "layer": L, "net": net}
        if (t["x1_mm"], t["y1_mm"]) != (t["x2_mm"], t["y2_mm"]) and not ok(t):
            return None
        tracks.append(t)
    return [t for t in tracks if (t["x1_mm"], t["y1_mm"]) != (t["x2_mm"], t["y2_mm"])], vias


def violations(board, s) -> set[str]:
    """Tracks closer than the pair's clearance to another net's copper (a bucket grid keeps it fast)."""
    cls: dict = {}

    def clearance(a, b):
        if (a, b) not in cls:
            cls[(a, b)] = pair_clearance(s, a, b) - 1e-6
        return cls[(a, b)]

    B = 2.0
    buckets: dict = {}

    def put(item, x0, y0, x1, y1):
        for bi in range(int(x0 // B), int(x1 // B) + 1):
            for bj in range(int(y0 // B), int(y1 // B) + 1):
                buckets.setdefault((bi, bj), []).append(item)

    for f in board["footprints"]:
        for p in f["pads"]:
            b = pad_box(p)
            put(("pad", p, pad_layers(p), b), *b)
    for v in board["vias"]:
        r = v["size_mm"] / 2
        put(("via", v, set(LAYERS), None), v["x_mm"] - r, v["y_mm"] - r, v["x_mm"] + r, v["y_mm"] + r)
    for t in board["tracks"]:
        put(("track", t, {t["layer"]}, None), min(t["x1_mm"], t["x2_mm"]), min(t["y1_mm"], t["y2_mm"]), max(t["x1_mm"], t["x2_mm"]), max(t["y1_mm"], t["y2_mm"]))
    bad: set[str] = set()
    for t in board["tracks"]:
        seg = (t["x1_mm"], t["y1_mm"], t["x2_mm"], t["y2_mm"])
        w = t["width_mm"] / 2
        x0, x1 = min(seg[0], seg[2]), max(seg[0], seg[2])
        y0, y1 = min(seg[1], seg[3]), max(seg[1], seg[3])
        near = {id(it[1]): it for bi in range(int((x0 - 1) // B), int((x1 + 1) // B) + 1) for bj in range(int((y0 - 1) // B), int((y1 + 1) // B) + 1)
                for it in buckets.get((bi, bj), [])}
        for kind, o, ls, b in near.values():
            if o is t or o["net"] == t["net"] or t["layer"] not in ls or (not o["net"] and kind != "pad"):
                continue
            if kind == "pad":
                gap = pad_seg_gap(o, seg) - w
            elif kind == "via":
                gap = seg_point_dist(*seg, o["x_mm"], o["y_mm"]) - o["size_mm"] / 2 - w
            else:
                gap = seg_seg_dist(seg, (o["x1_mm"], o["y1_mm"], o["x2_mm"], o["y2_mm"])) - w - o["width_mm"] / 2
            if gap < clearance(t["net"], o["net"]):
                # Both tracks of a clash are ripped: which one is wrong cannot be told, and both get routed again.
                # A pad or via stays.
                bad.add(t["uuid"])
                if kind == "track":
                    bad.add(o["uuid"])
    return bad


def locked_copper(board) -> tuple[set[str], set[str]]:
    """Tracks and vias that touch a locked part's pads: never ripped up."""
    boxes = [(pad_box(p), pad_layers(p)) for f in board["footprints"] if f.get("locked") for p in f["pads"]]
    ts = {t["uuid"] for t in board["tracks"] if any(t["layer"] in ls and (box_dist(b, t["x1_mm"], t["y1_mm"]) == 0 or box_dist(b, t["x2_mm"], t["y2_mm"]) == 0) for b, ls in boxes)}
    vs = {v["uuid"] for v in board["vias"] if any(box_dist(b, v["x_mm"], v["y_mm"]) == 0 for b, _ in boxes)}
    return ts, vs


def main() -> int:
    data = read_input()
    board, s, scope = data["board"], data["settings"], data["scope"]
    repair = "--repair" in sys.argv
    planes = plane_nets(board)
    all_nets = sorted({p["net"] for f in board["footprints"] for p in f["pads"] if p["net"]} | {t["net"] for t in board["tracks"] if t["net"]})
    refs = set(as_list(scope.get("refs")))
    nets = set(as_list(scope.get("nets"))) or {p["net"] for f in board["footprints"] if f["ref"] in refs for p in f["pads"] if p["net"]} or set(all_nets)
    routed_planes = sorted(n for n in nets if n in planes and not s.get("route_planes"))
    nets = sorted(n for n in nets if n and (n not in planes or s.get("route_planes")))
    keep_t, keep_v = locked_copper(board)

    rip_t: set[str] = set()
    rip_v: set[str] = set()
    if repair:
        # Each clashing track goes with the rest of its wire, so no stub is left behind; locked copper stays.
        rip_t, rip_v = wires(board, violations(board, s) - keep_t)
        rip_t, rip_v = rip_t - keep_t, rip_v - keep_v
        nets = sorted({t["net"] for t in board["tracks"] if t["uuid"] in rip_t})
    elif scope.get("rip_up"):
        rip_t = {t["uuid"] for t in board["tracks"] if t["net"] in nets} - keep_t
        rip_v = {v["uuid"] for v in board["vias"] if v["net"] in nets} - keep_v
    ops = [{"kind": "delete_track", "uuid": u} for u in sorted(rip_t)] + [{"kind": "delete_via", "uuid": u} for u in sorted(rip_v)]
    tracks = [t for t in board["tracks"] if t["uuid"] not in rip_t]
    vias = [v for v in board["vias"] if v["uuid"] not in rip_v]

    pairs = [(d, n, a, b) for n in nets for d, a, b in open_pairs(board, n, tracks, vias)]
    pairs.sort(key=lambda p: (p[0], p[1], p[2][0], p[3][0]))
    score = {"open": len(pairs), "routed": 0, "failed": 0, "vias": 0, "length_mm": 0.0, "ripped": len(rip_t) + len(rip_v)}
    what = "Repair" if repair else "Route"
    emit("frame", ops=ops, progress=0.0, score=score, note=f"{len(pairs)} connection{'s' if len(pairs) != 1 else ''} to make" + (f", {len(rip_t)} track(s) ripped up" if rip_t else ""))
    if not pairs:
        summ = ("No clearance problems to repair" if repair else f"Nothing to route on {len(nets)} net(s)") + (f" ({len(routed_planes)} left to the pour)" if routed_planes else "")
        emit("result", ops=ops, summary=summ, score=score)
        return 0

    t0 = time.time()
    rules = {n: net_rule(s, n) for n in nets}
    best = route_pass(board, s, all_nets, tracks, vias, pairs, rules, ops, score)
    hard: list = []
    last = best
    for attempt in range(2, 5):
        if not last["failed"] or not best["failed"]:
            break
        # Greedy order walls some pads in. Again with everything that has failed so far first; keep the best pass.
        hard += [(p[2][0], p[3][0]) for p in last["failed"] if (p[2][0], p[3][0]) not in hard]
        rank = {h: i for i, h in enumerate(hard)}
        order = sorted(pairs, key=lambda p: rank.get((p[2][0], p[3][0]), len(hard)))
        emit("frame", ops=ops, replace=True, progress=0.0, score={**score, "routed": 0, "failed": 0, "open": len(pairs)},
             note=f"Pass {attempt}: {len(hard)} hard connection{'s' if len(hard) != 1 else ''} first")
        last = again = route_pass(board, s, all_nets, tracks, vias, order, rules, ops, score)
        if (len(again["failed"]), again["score"]["length_mm"]) < (len(best["failed"]), best["score"]["length_mm"]):
            best = again
    sc = best["score"]
    failed = [f"{p[1]} {p[2][0]}–{p[3][0]} at {rules[p[1]]['track_mm']} mm" for p in best["failed"]]
    summary = (f"{what}: {sc['routed']} of {len(pairs)} connection(s) on {len({p[1] for p in pairs})} net(s), "
               f"{sc['vias']} via(s), {sc['length_mm']:.0f} mm" + (f"; {len(failed)} could not be routed at their class width" if failed else ""))
    sc["seconds"] = round(time.time() - t0, 1)
    final = ops + best["ops"]
    emit("result", ops=final if best["ops"] or rip_t or rip_v else [], summary=summary, score=sc, failed=failed[:20])
    return 0


def route_pass(board, s, all_nets, tracks, vias, pairs, rules, base_ops, score0):
    """Route the pairs in order. Streams each route; returns its ops, the pairs it could not make and its score."""
    score = {**score0, "routed": 0, "failed": 0, "vias": 0, "length_mm": 0.0, "open": len(pairs)}
    # One grid per track width and clearance: a cell is free for a track centre of that width on a net of that
    # clearance. New copper goes into all of them. A net is routed at its class width or left open, never narrower.
    grids: dict = {}
    for w, c in sorted({(r["track_mm"], r["clearance_mm"]) for r in rules.values()}):
        grids[(w, c)] = Grid({**board, "tracks": tracks, "vias": vias}, {**s, "track_mm": w, "clearance_mm": c}, all_nets, set(), set())
    copper = Copper({**board, "tracks": tracks, "vias": vias}, s)
    ops: list = []
    failed = []
    last_emit = 0.0
    pending: list = []

    def claim(gr, o):
        if o["kind"] == "add_track":
            gr.claim_seg(o["layer"], o["net"], (o["x1_mm"], o["y1_mm"], o["x2_mm"], o["y2_mm"]), o["width_mm"] / 2 + gr.reach_for(o["net"]))
        elif o["kind"] == "add_via":
            for L in LAYERS:
                gr.claim_disc(L, o["net"], o["x_mm"], o["y_mm"], o["size_mm"] / 2 + gr.reach_for(o["net"]))
            gr.add_hole(o["x_mm"], o["y_mm"], o["drill_mm"], o["net"])

    for k, pair in enumerate(pairs):
        d, net, (ka, a), (kb, b) = pair
        rule = rules[net]
        grid = grids[(rule["track_mm"], rule["clearance_mm"])]
        grid.s = {**grid.s, "via_mm": rule["via_mm"], "drill_mm": rule["drill_mm"]}
        nid = grid.net_id[net]
        A, Bp = (a["x_mm"], a["y_mm"], pad_layers(a)), (b["x_mm"], b["y_mm"], pad_layers(b))
        path = None
        for margin in WINDOWS_MM:
            path = grid.search(nid, A, Bp, margin)
            if path:
                break
        items = path_items(grid, path, net, A, Bp, copper, (a, b)) if path else None
        if not items:
            failed.append(pair)
            score["failed"] += 1
            score["open"] = len(pairs) - score["routed"] - score["failed"]
            continue
        ts, vs = items
        new = [track_op(t) for t in ts] + [{"kind": "add_via", **v} for v in vs]
        for o in new:
            copper.add(o)
            for gr in grids.values():
                claim(gr, o)
        score["length_mm"] = round(score["length_mm"] + sum(math.hypot(t["x2_mm"] - t["x1_mm"], t["y2_mm"] - t["y1_mm"]) for t in ts), 2)
        ops += new
        pending += new
        score["routed"] += 1
        score["vias"] += len(vs)
        score["open"] = len(pairs) - score["routed"] - score["failed"]
        now = time.time()
        if now - last_emit > 0.05 or k == len(pairs) - 1:
            emit("frame", ops=pending, progress=round(min(k + 1, len(pairs)) / len(pairs), 3), score=score, note=f"{net}: {ka} to {kb}")
            pending, last_emit = [], now
    if pending:
        emit("frame", ops=pending, progress=1.0, score=score, note="")
    return {"ops": ops, "failed": failed, "score": score}


if __name__ == "__main__":
    sys.exit(main())
