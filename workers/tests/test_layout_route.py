import math
import sys
import unittest

from layout_board import LAYOUT, board, pad, part, run

sys.path.insert(0, str(LAYOUT))
from layoutlib import islands  # noqa: E402
from route import Grid, path_items, violations  # noqa: E402

S = {"clearance_mm": 0.2, "track_mm": 0.25, "via_mm": 0.6, "drill_mm": 0.3, "edge_mm": 0.3, "grid_mm": 0.1}


def two_resistors(extra=()):
    return board([part("R1", 2, 5, [pad(1, "A", 2, 3), pad(2, "B", 2, 7)], w=1.2, h=5),
                  part("R2", 18, 5, [pad(1, "A", 18, 3), pad(2, "B", 18, 7)], w=1.2, h=5), *extra])


def apply(b, ops):
    b = dict(b, tracks=list(b["tracks"]), vias=list(b["vias"]))
    for i, o in enumerate(ops):
        if o["kind"] == "add_track":
            b["tracks"].append({**{k: v for k, v in o.items() if k != "kind"}, "uuid": f"n{i}"})
        elif o["kind"] == "add_via":
            b["vias"].append({**{k: v for k, v in o.items() if k != "kind"}, "uuid": f"v{i}", "layers": ["F.Cu", "B.Cu"]})
        elif o["kind"] == "delete_track":
            b["tracks"] = [t for t in b["tracks"] if t["uuid"] != o["uuid"]]
        elif o["kind"] == "delete_via":
            b["vias"] = [v for v in b["vias"] if v["uuid"] != o["uuid"]]
    return b


class Route(unittest.TestCase):
    def test_routes_every_open_connection_pad_to_pad_and_streams_each(self):
        b = two_resistors()
        frames, res = run("route.py", {"board": b, "settings": S})
        self.assertEqual(res["score"]["routed"], 2)
        self.assertEqual(res["score"]["failed"], 0)
        self.assertGreaterEqual(len(frames), 2)  # the plan, then the routes as they land
        self.assertEqual(sum(len(f["ops"]) for f in frames), len(res["ops"]))
        done = apply(b, res["ops"])
        for net in ("A", "B"):
            self.assertEqual(len(islands(done, net)), 1, net)
        self.assertEqual(violations(done, S), set())

    def test_goes_under_a_wall_with_vias(self):
        # A long pad of another net across the top layer between the two parts.
        wall = part("W1", 10, 5, [pad(1, "C", 10, 5, w=1.0, h=9.6)], w=1.2, h=9.8)
        b = two_resistors([wall])
        _, res = run("route.py", {"board": b, "settings": S, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 1)
        self.assertGreaterEqual(res["score"]["vias"], 2)
        done = apply(b, res["ops"])
        self.assertEqual(len(islands(done, "A")), 1)
        self.assertEqual(violations(done, S), set())

    def test_leaves_poured_nets_to_the_pour(self):
        b = two_resistors()
        b["zones"] = [{"uuid": "z", "net": "B", "layer": "B.Cu", "layers": ["B.Cu"], "outline": [[0, 0], [20, 0], [20, 10], [0, 10]]}]
        _, res = run("route.py", {"board": b, "settings": S})
        self.assertEqual(res["score"]["routed"], 1)
        self.assertNotIn("B", {o["net"] for o in res["ops"] if o["kind"] == "add_track"})

    def test_rip_up_replaces_a_nets_routing(self):
        old = {"uuid": "old", "x1_mm": 2, "y1_mm": 3, "x2_mm": 18, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        b = two_resistors()
        b["tracks"] = [old]
        _, plain = run("route.py", {"board": b, "settings": S, "scope": {"nets": ["A"]}})
        self.assertEqual(plain["score"]["open"], 0)  # already connected: nothing to do
        _, res = run("route.py", {"board": b, "settings": S, "scope": {"nets": ["A"], "rip_up": True}})
        self.assertIn({"kind": "delete_track", "uuid": "old"}, res["ops"])
        self.assertEqual(len(islands(apply(b, res["ops"]), "A")), 1)

    def test_repair_rips_up_a_track_through_another_nets_pad_and_reconnects(self):
        bad = {"uuid": "bad", "x1_mm": 2, "y1_mm": 3, "x2_mm": 2, "y2_mm": 3.01, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        cross = [{"uuid": "x1", "x1_mm": 2, "y1_mm": 3, "x2_mm": 10, "y2_mm": 7, "width_mm": 0.25, "layer": "F.Cu", "net": "A"},
                 {"uuid": "x2", "x1_mm": 10, "y1_mm": 7, "x2_mm": 18, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}]
        b = two_resistors([part("R3", 10, 7, [pad(1, "B", 10, 7)])])
        b["tracks"] = cross + [bad]
        self.assertTrue({"x1", "x2"} & violations(b, S))
        frames, res = run("route.py", {"board": b, "settings": S}, "--repair")
        self.assertTrue(any(o["kind"] == "delete_track" for o in res["ops"]))
        done = apply(b, res["ops"])
        self.assertEqual(violations(done, S), set())
        self.assertEqual(len(islands(done, "A")), 1)

    def test_a_track_past_the_corner_of_a_round_pad_is_not_a_violation(self):
        # A diagonal track 0.2 mm off a 1.7 mm round pad's rim passes inside its bounding square's corner.
        rp = part("TP1", 10, 5, [{**pad(1, "B", 10, 5, w=1.7, h=1.7), "shape": "circle"}])
        b = two_resistors([rp])
        r, d = 0.85, 0.85 + 0.2 + 0.125  # rim, clearance, half the track
        c = d / math.sqrt(2)
        b["tracks"] = [{"uuid": "t", "x1_mm": 10 + c - 2, "y1_mm": 5 + c + 2, "x2_mm": 10 + c + 2, "y2_mm": 5 + c - 2, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}]
        self.assertEqual(violations(b, S), set())
        # ... and the same track through the rim is one.
        b["tracks"][0] = {**b["tracks"][0], "x1_mm": 10 - 2, "y1_mm": 5 + 2.5, "x2_mm": 10 + 2, "y2_mm": 5 - 1.5}
        self.assertEqual(violations(b, S), {"t"})

    def test_a_track_past_the_end_of_an_oval_or_the_corner_of_a_rounded_pad_is_not_a_violation(self):
        ov = part("J1", 10, 5, [{**pad(1, "B", 10, 5, w=1.0, h=2.0), "shape": "oval"}])
        b = two_resistors([ov])
        # Past the top end cap (centre 10, 5.5, radius 0.5), on the diagonal: 0.2 mm clear of the cap.
        c = (0.5 + 0.2 + 0.125 + 0.01) / math.sqrt(2)
        b["tracks"] = [{"uuid": "t", "x1_mm": 10 + c - 2, "y1_mm": 4.5 - c - 2, "x2_mm": 10 + c + 2, "y2_mm": 4.5 - c + 2, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}]
        self.assertEqual(violations(b, S), set())

    def test_both_tracks_of_a_crossing_are_ripped(self):
        long_ = {"uuid": "long", "x1_mm": 3, "y1_mm": 5, "x2_mm": 17, "y2_mm": 5, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        short = {"uuid": "short", "x1_mm": 10, "y1_mm": 4, "x2_mm": 10, "y2_mm": 6, "width_mm": 0.25, "layer": "F.Cu", "net": "B"}
        b = two_resistors()
        b["tracks"] = [long_, short]
        self.assertEqual(violations(b, S), {"long", "short"})

    def test_repair_leaves_no_piece_of_a_wire_behind(self):
        # A wire from R1.1 to R2.1 in three pieces; a B track crosses the middle piece.
        wire = [{"uuid": "a1", "x1_mm": 2, "y1_mm": 3, "x2_mm": 6, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"},
                {"uuid": "a2", "x1_mm": 6, "y1_mm": 3, "x2_mm": 14, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"},
                {"uuid": "a3", "x1_mm": 14, "y1_mm": 3, "x2_mm": 18, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}]
        cross = {"uuid": "b1", "x1_mm": 10, "y1_mm": 2, "x2_mm": 10, "y2_mm": 4, "width_mm": 0.25, "layer": "F.Cu", "net": "B"}
        b = two_resistors()
        b["tracks"] = wire + [cross]
        _, res = run("route.py", {"board": b, "settings": S}, "--repair")
        gone = {o["uuid"] for o in res["ops"] if o["kind"] == "delete_track"}
        self.assertTrue({"a1", "a2", "a3", "b1"} <= gone, gone)
        done = apply(b, res["ops"])
        self.assertEqual(violations(done, S), set())
        self.assertEqual(len(islands(done, "A")), 1)

    def test_a_wire_ends_at_a_junction(self):
        from layoutlib import wires
        # A T: R1.1 -> junction (10, 3) -> R2.1, and a branch from the junction down to R3.1.
        t = lambda u, x1, y1, x2, y2: {"uuid": u, "x1_mm": x1, "y1_mm": y1, "x2_mm": x2, "y2_mm": y2, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        b = two_resistors([part("R3", 10, 8, [pad(1, "A", 10, 8)])])
        b["tracks"] = [t("l1", 2, 3, 6, 3), t("l2", 6, 3, 10, 3), t("r", 10, 3, 18, 3), t("d", 10, 3, 10, 8)]
        self.assertEqual(wires(b, {"l1"}), ({"l1", "l2"}, set()))
        self.assertEqual(wires(b, {"d"}), ({"d"}, set()))

    def test_no_part_of_a_track_enters_a_keepout_that_forbids_tracks(self):
        # A keep-out strip whose edge lies just beside the straight path: the track's edge, not only its centre, stays out.
        ko = {"uuid": "k", "net": "", "layer": "F.Cu", "layers": ["F.Cu", "B.Cu"], "outline": [[4, 3.05], [16, 3.05], [16, 4], [4, 4]],
              "keepout": {"tracks": False, "vias": False, "pads": True, "copperpour": False, "footprints": True}}
        b = two_resistors()
        b["zones"] = [ko]
        _, res = run("route.py", {"board": b, "settings": S})
        self.assertEqual(res["score"]["failed"], 0)
        for o in res["ops"]:
            if o["kind"] == "add_track" and max(o["x1_mm"], o["x2_mm"]) > 4 and min(o["x1_mm"], o["x2_mm"]) < 16:
                near = max(o["y1_mm"], o["y2_mm"]) + o["width_mm"] / 2
                far = min(o["y1_mm"], o["y2_mm"]) - o["width_mm"] / 2
                self.assertTrue(near <= 3.05 or far >= 4, o)
            if o["kind"] == "add_via":
                self.assertFalse(4 - 0.3 < o["x_mm"] < 16 + 0.3 and 3.05 - 0.3 < o["y_mm"] < 4 + 0.3, o)

    def test_no_via_in_a_keepout_that_forbids_vias_even_where_tracks_may_go(self):
        # A wall on F.Cu forces a via; the only room for it on the left is a no-vias area (tracks allowed).
        wall = {"uuid": "w", "net": "", "layer": "F.Cu", "layers": ["F.Cu"], "outline": [[9.5, 0], [10.5, 0], [10.5, 10], [9.5, 10]],
                "keepout": {"tracks": False, "vias": True, "pads": True, "copperpour": False, "footprints": True}}
        novia = {"uuid": "n", "net": "", "layer": "F.Cu", "layers": ["F.Cu", "B.Cu"], "outline": [[3, 0], [9.5, 0], [9.5, 10], [3, 10]],
                 "keepout": {"tracks": True, "vias": False, "pads": True, "copperpour": False, "footprints": True}}
        b = two_resistors()
        b["zones"] = [wall, novia]
        _, res = run("route.py", {"board": b, "settings": S})
        vias = [o for o in res["ops"] if o["kind"] == "add_via"]
        self.assertTrue(vias)
        for v in vias:
            self.assertFalse(3 - 0.3 < v["x_mm"] < 9.5 + 0.3, v)

    def test_pads_that_share_a_number_are_still_separate_copper(self):
        # A tactile switch: two pads numbered 2, joined only through the part, as KiCad counts them (not jumpers).
        sw = part("SW1", 10, 5, [pad(2, "A", 8, 3), pad(2, "A", 8, 7), pad(1, "B", 12, 3), pad(1, "B", 12, 7)], w=5, h=5)
        b = board([sw])
        self.assertEqual(len(islands(b, "A")), 2)
        _, res = run("route.py", {"board": b, "settings": S, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 1)
        self.assertEqual(len(islands(apply(b, res["ops"]), "A")), 1)

    def test_a_via_keeps_hole_to_hole_spacing_and_reuses_a_via_of_its_net_on_the_same_spot(self):
        b = two_resistors()
        b["vias"] = [{"uuid": "v0", "x_mm": 10.0, "y_mm": 5.0, "size_mm": 0.6, "drill_mm": 0.3, "net": "A", "layers": ["F.Cu", "B.Cu"]}]
        s = {**S, "hole_to_hole_mm": 0.25}
        g = Grid(b, s, ["A", "B"], set(), set())
        nid = g.net_id["A"]
        at = lambda x, y: g.cell(x, y)
        # Holes 0.3 mm each: centres closer than 0.3 + 0.25 = 0.55 mm are too close, even on the same net.
        self.assertFalse(g.via_fits(*at(10.5, 5.0), nid))
        self.assertTrue(g.via_fits(*at(10.6, 5.0), nid))
        # Exactly on it: that via is used, no second one stacked.
        self.assertTrue(g.via_fits(*at(10.0, 5.0), nid))
        i, j = at(10.0, 5.0)
        _, vias = path_items(g, [(i - 5, j, "F.Cu"), (i, j, "F.Cu"), (i, j, "B.Cu"), (i + 5, j, "B.Cu")], "A", (9.5, 5.0, ["F.Cu"]), (10.5, 5.0, ["B.Cu"]))
        self.assertEqual(vias, [])

    def test_a_via_keeps_clear_of_a_big_hole_more_than_a_millimetre_away(self):
        g = Grid(two_resistors(), {**S, "hole_to_hole_mm": 0.5}, ["A", "B"], set(), set())
        g.add_hole(9.95, 5.0, 2.0, None)  # a connector's 2 mm mounting peg
        # Edges must be 0.5 mm apart: centres closer than (2.0 + 0.3) / 2 + 0.5 = 1.65 mm are too close.
        self.assertFalse(g.via_fits(*g.cell(11.5, 5.0), g.net_id["A"]))
        self.assertTrue(g.via_fits(*g.cell(11.7, 5.0), g.net_id["A"]))

    def test_a_via_keeps_hole_to_hole_spacing_from_a_parts_drilled_holes(self):
        # A connector's unplated peg, 1 mm across: a via's hole needs (1.0 + 0.3) / 2 + 0.5 = 1.15 mm between centres.
        peg = part("J1", 10, 5, [pad("", None, 10, 5, w=1.0, h=1.0, layers=("F.Cu", "B.Cu"), drill=1.0)], w=1.2, h=1.2)
        g = Grid(two_resistors([peg]), {**S, "hole_to_hole_mm": 0.5}, ["A", "B"], set(), set())
        self.assertFalse(g.via_fits(*g.cell(11.1, 5.0), g.net_id["A"]))

    # Net classes as KiCad reads them: the clearance between two items is the larger of their two classes'.
    CLASSES = {**S, "min_track_mm": 0.15,
               "netclasses": {"Default": {"name": "Default", "clearance": 0.2, "track_width": 0.25, "via_diameter": 0.6, "via_drill": 0.3},
                              "Power": {"name": "Power", "clearance": 0.4, "track_width": 1.0, "via_diameter": 1.0, "via_drill": 0.5}},
               "patterns": [{"netclass": "Power", "pattern": "PWR*"}]}

    def gap_board(top_net, bottom_net, gap_mm, through_net="A"):
        """Two pads on both layers across the board with a gap between them at y = 5; through_net's two pads either side."""
        h = (10 - gap_mm) / 2
        wall = part("W1", 10, 5, [pad(1, top_net, 10, h / 2, w=1.0, h=h, layers=("*.Cu",)),
                                  pad(2, bottom_net, 10, 10 - h / 2, w=1.0, h=h, layers=("*.Cu",))], w=1.2, h=10)
        ends = [part("R1", 2, 5, [pad(1, through_net, 2, 5)]), part("R2", 18, 5, [pad(1, through_net, 18, 5)])]
        other = part("P1", 2, 8.5, [pad(1, "PWR_X", 2, 8.5)])  # a Power net elsewhere on the board
        return board([*ends, wall, other])

    def test_a_default_net_passes_a_gap_between_default_nets_at_its_own_clearance(self):
        # 0.8 mm between two Default-class pads: a 0.25 mm track needs 0.25 + 2 x 0.2 = 0.65 mm. At the largest class
        # clearance on the board (0.4 mm) it would need 1.05 mm and fail.
        b = Route.gap_board("C", "D", 0.8)
        _, res = run("route.py", {"board": b, "settings": Route.CLASSES, "scope": {"nets": ["A"]}})
        self.assertEqual((res["score"]["routed"], res["score"]["failed"]), (1, 0), res["summary"])
        self.assertEqual(violations(apply(b, res["ops"]), Route.CLASSES), set())

    def test_a_track_exactly_at_clearance_is_legal(self):
        # 0.65 mm between two pads is exactly a 0.25 mm track plus 0.2 mm each side: KiCad allows equal, so must the
        # router (fine-pitch pins are often exactly this tight).
        b = Route.gap_board("C", "D", 0.65)
        _, res = run("route.py", {"board": b, "settings": Route.CLASSES, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 1, res["summary"])
        self.assertEqual(violations(apply(b, res["ops"]), Route.CLASSES), set())

    def test_next_to_a_power_net_the_power_clearance_holds(self):
        # The same 0.8 mm gap with a Power pad on one side: 0.325 + 0.525 = 0.85 mm needed, so no way through.
        _, res = run("route.py", {"board": Route.gap_board("C", "PWR_Y", 0.8), "settings": Route.CLASSES, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 0, res["summary"])
        # 1.0 mm is enough: 0.2 mm on the Default side, 0.4 mm on the Power side.
        b = Route.gap_board("C", "PWR_Y", 1.0)
        _, res = run("route.py", {"board": b, "settings": Route.CLASSES, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 1, res["summary"])
        self.assertEqual(violations(apply(b, res["ops"]), Route.CLASSES), set())

    def test_violations_judge_each_pair_at_its_own_clearance(self):
        b = Route.gap_board("C", "PWR_Y", 1.0)
        # A 0.25 mm track on net A 0.3 mm from the Default pad's edge and, separately, 0.3 mm from the Power pad's edge.
        near_c = {"uuid": "c", "x1_mm": 9.5 - 0.425, "y1_mm": 1, "x2_mm": 9.5 - 0.425, "y2_mm": 3, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        near_p = {"uuid": "p", "x1_mm": 9.5 - 0.425, "y1_mm": 7, "x2_mm": 9.5 - 0.425, "y2_mm": 9, "width_mm": 0.25, "layer": "F.Cu", "net": "A"}
        b["tracks"] = [near_c, near_p]
        self.assertEqual(violations(b, Route.CLASSES), {"p"})

    def test_a_net_is_never_routed_below_its_class_width(self):
        # The power net's two pads either side of a gap a 0.25 mm track fits but a 1.0 mm one does not: it stays open
        # and is reported, never necked down to the project's minimum width.
        b = Route.gap_board("C", "D", 1.0, through_net="PWR_A")
        _, res = run("route.py", {"board": b, "settings": Route.CLASSES, "scope": {"nets": ["PWR_A"]}})
        widths = {o["width_mm"] for o in res["ops"] if o["kind"] == "add_track"}
        self.assertTrue(all(w >= 1.0 for w in widths), widths)
        self.assertEqual((res["score"]["routed"], res["score"]["failed"]), (0, 1), res["summary"])
        self.assertTrue(any("PWR_A" in f and "1.0 mm" in f for f in res["failed"]), res["failed"])

    def test_never_puts_a_via_in_an_smd_pad(self):
        # Net A: a top pad and a bottom pad stacked on each other. The cheapest path is one via in the middle of both
        # pads; with tented (unfilled) vias that wicks solder, so the via has to sit beside the pads.
        top = part("U1", 10, 5, [pad(1, "A", 10, 5, w=1.2, h=1.2)], w=1.4, h=1.4)
        bot = part("U2", 10, 5, [pad(1, "A", 10, 5, w=1.2, h=1.2, layers=("B.Cu",))], w=1.4, h=1.4)
        b = board([top, bot])
        g = Grid(b, S, ["A"], set(), set())
        self.assertFalse(g.via_fits(*g.cell(10, 5), g.net_id["A"]))
        self.assertFalse(g.via_fits(*g.cell(10.6, 5), g.net_id["A"]))  # half a via over the pad edge is in the pad too
        self.assertTrue(g.via_fits(*g.cell(11.5, 5), g.net_id["A"]))
        _, res = run("route.py", {"board": b, "settings": S})
        self.assertEqual(res["score"]["routed"], 1, res["summary"])
        done = apply(b, res["ops"])
        self.assertEqual(len(islands(done, "A")), 1)
        vias = [o for o in res["ops"] if o["kind"] == "add_via"]
        self.assertTrue(vias)
        for v in vias:
            self.assertGreaterEqual(math.hypot(max(abs(v["x_mm"] - 10) - 0.6, 0), max(abs(v["y_mm"] - 5) - 0.6, 0)), v["size_mm"] / 2, v)

    def test_the_end_onto_an_off_grid_pad_centre_keeps_clearance(self):
        # Net A's pad centre is 0.04 mm off the 0.1 mm grid, towards net C's pad. The grid cell next to it is legal by
        # 0.015 mm, the true centre is 0.025 mm too close: snapping the track end onto the centre would break clearance.
        tgt = part("U1", 10.04, 5, [pad(1, "A", 10.04, 5, w=0.2, h=1.0), pad(2, "C", 10.45, 5, w=0.2, h=1.0)], w=1.0, h=1.2)
        src = part("R1", 2, 5, [pad(1, "A", 2, 5)])
        b = board([src, tgt])
        _, res = run("route.py", {"board": b, "settings": S, "scope": {"nets": ["A"]}})
        self.assertEqual(res["score"]["routed"], 1, res["summary"])
        done = apply(b, res["ops"])
        self.assertEqual(violations(done, S), set())
        self.assertEqual(len(islands(done, "A")), 1)

    def test_same_input_same_result(self):
        b = two_resistors()
        self.assertEqual(run("route.py", {"board": b, "settings": S})[1]["ops"], run("route.py", {"board": b, "settings": S})[1]["ops"])


if __name__ == "__main__":
    unittest.main()
