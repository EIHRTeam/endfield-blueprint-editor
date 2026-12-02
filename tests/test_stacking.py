"""Run: .venv-desktop/Scripts/python.exe -m unittest discover -s tests -p test_stacking.py -v"""
from __future__ import annotations

import copy
import itertools
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from scripts.ocr import devices
from scripts.ocr.pipeline import validate_reconstruction
from scripts.ocr.stacking import DeviceOccupancy, node_cells

ROOT = Path(__file__).resolve().parents[1]
ADMISSIONS = ("log_conditioner", "log_pipe_conditioner")
WAREHOUSES = ("loader_1", "unloader_1")
FLOORS = ("log_hongs_bus", "log_hongs_bus_source")
LOGISTICS = ADMISSIONS + ("other_logistic",)
IDS = ADMISSIONS + WAREHOUSES + FLOORS + ("ordinary_machine", "other_logistic")
BUILDINGS = json.loads((ROOT / "data/tables/FactoryBuildingTable.json").read_text(encoding="utf-8"))


def node(bid, direction=0, x=4, z=4):
    return {"templateId": bid, "direction": direction, "position": {"x": x, "z": z}}


def layout(nodes):
    return {"size": {"x": 50, "z": 50}, "nodes": nodes, "conveyors": []}


class Assets:
    """Actual game footprint sizes, deterministic distinct pixel templates for visual recovery."""
    def __init__(self):
        entities = {**BUILDINGS, **{bid: BUILDINGS.get(bid, {"range": {"width": 1, "depth": 1}}) for bid in IDS}}
        self.logistics = dict.fromkeys(LOGISTICS)
        self.baker = SimpleNamespace(entities=entities, logistics=self.logistics, table=lambda _: {})

    def building(self, bid, direction, cell, mode="normal", with_icon=False):
        size = self.baker.entities[bid]["range"]
        w, h = size["width"], size["depth"]
        if direction % 2:
            w, h = h, w
        rng = np.random.default_rng(IDS.index(bid) * 100 + direction)
        gray = rng.integers(10, 45, (h * cell, w * cell), dtype=np.uint8)
        rgba = np.dstack([gray, gray, gray, np.full(gray.shape, 255, np.uint8)])
        rgba[0, 0, :2] = IDS.index(bid) + 1, direction
        return rgba


class StackingTests(unittest.TestCase):
    def setUp(self):
        self.assets = Assets()

    def test_ocr_validation_both_orders_all_rotations_and_port_cells(self):
        for admission, warehouse, direction, offset in itertools.product(ADMISSIONS, WAREHOUSES, range(4), range(3)):
            base = node(warehouse, direction)
            overlay = node(admission, (direction + 1) % 4,
                           4 + (0 if direction % 2 else offset), 4 + (offset if direction % 2 else 0))
            for nodes in ([base, overlay], [overlay, base]):
                validate_reconstruction(layout(nodes), self.assets)

    def test_admissions_overlay_every_different_template(self):
        for admission, host, direction in itertools.product(ADMISSIONS, self.assets.baker.entities, range(4)):
            if host == admission:
                continue
            size = self.assets.baker.entities[host]["range"]
            w, h = size["width"], size["depth"]
            if direction % 2:
                w, h = h, w
            base = node(host, direction)
            overlay = node(admission, (direction + 1) % 4, 4 + w - 1, 4 + h - 1)
            for pair in ([base, overlay], [overlay, base]):
                with self.subTest(admission=admission, host=host, direction=direction):
                    validate_reconstruction(layout(pair), self.assets)
                    occupied = DeviceOccupancy(LOGISTICS)
                    for item in pair:
                        cells = node_cells(item, self.assets.baker.entities)
                        self.assertTrue(occupied.can_place(item["templateId"], cells))
                        occupied.add(item["templateId"], cells)
            occupied = DeviceOccupancy(LOGISTICS)
            occupied.add(admission, node_cells(overlay, self.assets.baker.entities))
            self.assertFalse(occupied.can_place(admission, node_cells(overlay, self.assets.baker.entities)))

    def test_three_layers_all_orders_and_fourth_conflicts(self):
        for floor, warehouse, admission in itertools.product(FLOORS, WAREHOUSES, ADMISSIONS):
            stack = [node(floor), node(warehouse), node(admission)]
            for nodes in itertools.permutations(stack):
                validate_reconstruction(layout(list(nodes)), self.assets)
            other = next(a for a in ADMISSIONS if a != admission)
            for nodes in itertools.permutations(stack + [node(other)]):
                validate_reconstruction(layout(list(nodes)), self.assets)
            for extra in (admission,) + WAREHOUSES + ("ordinary_machine", "other_logistic"):
                for nodes in (stack + [node(extra)], [node(extra)] + stack):
                    with self.assertRaisesRegex(ValueError, "重叠"):
                        validate_reconstruction(layout(nodes), self.assets)

    def test_invalid_pairs_and_legacy_floor_stacking(self):
        forbidden = ([(a, a) for a in ADMISSIONS]
                     + list(itertools.product(WAREHOUSES, repeat=2))
                     + list(itertools.product(FLOORS, repeat=2))
                     + [("ordinary_machine", bid) for bid in IDS if bid not in ADMISSIONS]
                     + [("other_logistic", bid) for bid in WAREHOUSES])
        for a, b in forbidden:
            for pair in ((a, b), (b, a)):
                with self.subTest(pair=pair), self.assertRaisesRegex(ValueError, "重叠"):
                    validate_reconstruction(layout([node(bid) for bid in pair]), self.assets)
        for floor in FLOORS:
            for pair in ((floor, "other_logistic"), ("other_logistic", floor)):
                validate_reconstruction(layout([node(bid) for bid in pair]), self.assets)
        for admission in ADMISSIONS:
            pair = [node("ordinary_machine"), node(admission), node("ordinary_machine")]
            with self.assertRaisesRegex(ValueError, "重叠"):
                validate_reconstruction(layout(pair), self.assets)
            with self.assertRaisesRegex(ValueError, "超出网格"):
                validate_reconstruction(layout([node(admission, x=50, z=49)]), self.assets)

    def recognize_candidates(self, hits):
        # Mock only template-score measurement. The actual image contains the measured templates,
        # so admission stroke checks and rectangular candidate occupancy still inspect real pixels.
        def scans(state, jobs, span):
            result = []
            for rgba, *_ in jobs:
                bid, direction = IDS[int(rgba[0, 0, 0]) - 1], int(rgba[0, 0, 1])
                hit = hits.get((bid, direction))
                result.append(([hit] if hit else [], {}))
            return result
        image = np.full((12 * 24, 12 * 24, 3), 229, np.uint8)
        for (bid, direction), (score, x, z) in sorted(hits.items(), key=lambda item: item[1][0]):
            pixels = self.assets.building(bid, direction, 24)[:, :, :3]
            h, w = pixels.shape[:2]
            image[z*24:z*24+h, x*24:x*24+w] = pixels
        with patch.object(devices, "_map_scans", scans), \
                patch.object(devices, "_foreground_pipe_mask", return_value=np.zeros(image.shape[:2], np.uint8)), \
                patch.object(devices, "_logistic_layer", return_value=None):
            return devices.recognize_devices(image, {"cell_size": 24, "origin": [0, 0], "size": [12, 12]},
                                             assets=self.assets, template_ids=IDS, match_products=False)

    def test_candidate_selection_both_score_orders_and_rotations(self):
        for admission, host, direction, admission_first in itertools.product(
                ADMISSIONS, WAREHOUSES + FLOORS + ("ordinary_machine", "other_logistic"), range(4), (True, False)):
            hits = {(admission, 0): (.99 if admission_first else .95, 1, 1),
                    (host, direction): (.95 if admission_first else .99, 1, 1)}
            result = self.recognize_candidates(hits)
            with self.subTest(admission=admission, host=host, direction=direction):
                self.assertCountEqual([n["templateId"] for n in result["nodes"]], [admission, host])
                validate_reconstruction(layout(result["nodes"]), self.assets)

    def test_candidate_selection_keeps_exact_pairs_and_rejects_duplicates(self):
        for ordering in itertools.permutations([FLOORS[0], WAREHOUSES[0], ADMISSIONS[0]]):
            hits = {(bid, 0): (.99 - i * .01, 1, 1) for i, bid in enumerate(ordering)}
            hits.update({(ADMISSIONS[0], 1): (.8, 1, 1), (WAREHOUSES[1], 0): (.79, 1, 1),
                         ("other_logistic", 0): (.78, 1, 1)})
            result = self.recognize_candidates(hits)
            self.assertCountEqual([n["templateId"] for n in result["nodes"]], ordering)
            validate_reconstruction(layout(result["nodes"]), self.assets)
        for bid in WAREHOUSES + FLOORS:
            hits = {(bid, 0): (.99, 1, 1), ("ordinary_machine", 0): (.9, 1, 1)}
            self.assertEqual(len(self.recognize_candidates(hits)["nodes"]), 1)
        hits = {(WAREHOUSES[0], 0): (.99, 1, 1), ("other_logistic", 0): (.98, 1, 1)}
        self.assertEqual(len(self.recognize_candidates(hits)["nodes"]), 1)

    def recover(self, bid, existing, direction=0, x=2, z=1):
        size, cell = 8, 48
        image = np.full((size * cell, size * cell, 3), 25, np.uint8)
        image[z*cell:(z+1)*cell, x*cell:(x+1)*cell] = self.assets.building(bid, direction, cell)[:, :, :3]
        registration = {"grid": {"cell_size": cell, "origin": [0, 0], "size": [size, size]},
                        "images": [{"occlusions": [[0, 0, size * cell, size * cell]],
                                    "transform": [[1, 0, 0], [0, 1, 0]]}]}
        nodes, diagnostics = copy.deepcopy(existing), []
        result = devices.recover_translucent_logistics([image], registration, nodes, diagnostics, self.assets)
        return result, nodes

    def test_translucent_recovery_on_rotated_warehouse_and_other_hosts(self):
        for admission, host, direction in itertools.product(
                ADMISSIONS, WAREHOUSES + ("ordinary_machine", "other_logistic"), range(4)):
            original = [node(host, direction, 1, 1)]
            result, nodes = self.recover(admission, original, direction, 1, 1)
            with self.subTest(admission=admission, host=host, direction=direction):
                self.assertEqual(len(result), 1)
                self.assertEqual(result[0]["templateId"], admission)
                validate_reconstruction(layout(nodes), self.assets)
        for floor in FLOORS:
            result, nodes = self.recover("other_logistic", [node(floor, 0, 1, 1)])
            self.assertEqual(len(result), 1)
            validate_reconstruction(layout(nodes), self.assets)

    def test_translucent_recovery_rejects_illegal_overlaps_and_duplicates(self):
        for existing in ([node(WAREHOUSES[0], 0, 1, 1)], [node("ordinary_machine", 0, 2, 1)]):
            result, _ = self.recover("other_logistic", existing)
            self.assertEqual(result, [])
        for admission in ADMISSIONS:
            existing = [node(WAREHOUSES[0], 0, 1, 1), node(admission, 0, 2, 1)]
            result, _ = self.recover(admission, existing)
            self.assertEqual(result, [])
        occupied = DeviceOccupancy(LOGISTICS)
        base = node(WAREHOUSES[0], 0, 1, 1)
        occupied.add(base["templateId"], node_cells(base, self.assets.baker.entities))
        self.assertFalse(occupied.can_place("other_logistic", {(2, 1)}))


if __name__ == "__main__":
    unittest.main()
