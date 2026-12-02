"""Admission detection regressions using the project's actual sprites and item data.

Run: .venv-desktop/Scripts/python.exe -m unittest discover -s tests -p test_admission.py -v
"""
from __future__ import annotations

import copy
import unittest

import cv2
import numpy as np

from scripts.ocr import admission, devices
from scripts.ocr.assets import RecognitionAssets, composite


class SmallProductBank:
    """Limit only the badge vocabulary; retain real renderers, pixels and matching."""
    def __init__(self, assets):
        self.assets = assets

    def __getattr__(self, name):
        return getattr(self.assets, name)

    @property
    def product_ids(self):
        return ('item_liquid_water', 'item_gas_inert', 'item_iron_ore')


class AdmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.assets = RecognitionAssets()

    def canvas(self, cols=8, rows=8, cell=64):
        image = np.full((rows*cell, cols*cell, 3), 229, np.uint8)
        image[::cell] = 215
        image[:, ::cell] = 215
        return image, {'cell_size': cell, 'origin': [0, 0], 'size': [cols, rows]}

    def paste(self, image, bid, x, y, cell=64, direction=0, product=None):
        if product:
            native = self.assets.baker.building(bid, direction, product=product)
            rgba = cv2.cvtColor(np.array(native), cv2.COLOR_RGBA2BGRA)
            rgba = cv2.resize(rgba, (cell, cell), interpolation=cv2.INTER_AREA)
        else:
            rgba = self.assets.building(bid, direction, cell)
        h, w = rgba.shape[:2]
        image[y*cell:y*cell+h, x*cell:x*cell+w] = composite(rgba)

    def detect(self, image, grid, inventory=None, products=False, assets=None):
        return devices.recognize_devices(
            image, grid, assets=assets or self.assets,
            template_ids=['log_conditioner', 'log_pipe_conditioner'],
            match_products=products, inventory=inventory)

    def test_native_alias_glyphs_are_identical_in_every_direction(self):
        for direction in range(4):
            np.testing.assert_array_equal(
                self.assets.building('log_conditioner', direction, 24),
                self.assets.building('log_pipe_conditioner', direction, 24))

    def test_empty_faint_grid_does_not_create_admissions(self):
        image, grid = self.canvas()
        rng = np.random.default_rng(20261026)
        image = np.clip(image.astype(np.int16)+rng.integers(-2, 3, image.shape[:2])[:, :, None],
                        0, 255).astype(np.uint8)
        result = self.detect(image, grid, inventory=[
            {'templateId': 'log_pipe_conditioner', 'confidence': .99, 'count': 99}])
        self.assertEqual(result['nodes'], [])

    def test_machine_frames_and_corners_do_not_become_admissions(self):
        image, grid = self.canvas(cols=12, rows=12)
        self.paste(image, 'furnance_1', 1, 1)
        self.paste(image, 'storager_1', 6, 6)
        result = self.detect(image, grid)
        self.assertEqual(result['nodes'], [])

    def test_real_plain_glyphs_survive_all_rotations_without_alias_duplicates(self):
        for direction in range(4):
            with self.subTest(direction=direction):
                image, grid = self.canvas()
                self.paste(image, 'log_conditioner', 3, 3, direction=direction)
                result = self.detect(image, grid)
                self.assertEqual(len(result['nodes']), 1)
                self.assertEqual(result['nodes'][0]['position'], {'x': 3, 'z': 3})
                self.assertIn(result['nodes'][0]['templateId'], admission.ADMISSION_PORTS)
                self.assertGreaterEqual(result['diagnostics'][0]['admissionInkSupport'], .65)

    def test_bare_admission_on_native_yellow_belt_is_not_lost_to_masked_candidate(self):
        for direction in range(4):
            for angle in (0, 90):
                with self.subTest(direction=direction, angle=angle):
                    image, grid = self.canvas()
                    cell, x, y = 64, 3, 3
                    belt = self.assets.baker.sprite('blueprint/icon_belt_grid').rotate(angle)
                    belt = cv2.cvtColor(np.array(belt), cv2.COLOR_RGBA2BGRA)
                    belt = cv2.resize(belt, (cell, cell), interpolation=cv2.INTER_AREA)
                    points = [(k, y) for k in range(1, 6)] if angle == 0 else [(x, k) for k in range(1, 6)]
                    for bx, by in points:
                        patch = image[by*cell:(by+1)*cell, bx*cell:(bx+1)*cell]
                        alpha = belt[:, :, 3:4].astype(float)/255
                        patch[:] = np.round(belt[:, :, :3]*alpha+patch*(1-alpha)).astype(np.uint8)
                    glyph = self.assets.building('log_conditioner', direction, cell)
                    patch = image[y*cell:(y+1)*cell, x*cell:(x+1)*cell]
                    alpha = glyph[:, :, 3:4].astype(float)/255
                    patch[:] = np.round(glyph[:, :, :3]*alpha+patch*(1-alpha)).astype(np.uint8)
                    result = self.detect(image, grid, products=True, assets=SmallProductBank(self.assets),
                                         inventory=[{'templateId': 'log_conditioner', 'confidence': .99}])
                    self.assertEqual(len(result['nodes']), 1)
                    self.assertEqual(result['nodes'][0]['position'], {'x': x, 'z': y})
                    self.assertEqual(result['nodes'][0]['templateId'], 'log_conditioner')
                    self.assertNotIn('productIcon', result['nodes'][0])

    def test_inventory_never_forces_detection_count(self):
        image, grid = self.canvas()
        for x in (1, 5):
            self.paste(image, 'log_conditioner', x, 2)
        result = self.detect(image, grid, inventory=[
            {'templateId': 'log_conditioner', 'confidence': .99, 'count': 0}])
        self.assertEqual(len(result['nodes']), 2)
        self.assertTrue(all(n['templateId'] == 'log_conditioner' for n in result['nodes']))

    def test_ink_support_rejects_blank_and_unseen_pixels(self):
        rgba = self.assets.building('log_conditioner', 0, 24)
        blank = np.full((24, 24), 229, np.uint8)
        self.assertEqual(admission.ink_support(blank, rgba, 0, 0, 24), 0.)
        native = cv2.cvtColor(composite(rgba), cv2.COLOR_BGR2GRAY)
        self.assertGreater(admission.ink_support(native, rgba, 0, 0, 24), .95)
        self.assertEqual(admission.ink_support(native, rgba, 0, 0, 24,
                                               coverage=np.zeros((24, 24), np.uint8)), 0.)
        self.assertGreater(admission.ink_support(native, rgba, 0, 0, 24,
                                                product_occluded=True), .95)

    def test_real_badge_occluded_pipe_is_one_node_and_product_beats_inventory(self):
        for product in ('item_liquid_water', 'item_gas_inert'):
            with self.subTest(product=product):
                image, grid = self.canvas()
                self.paste(image, 'log_pipe_conditioner', 2, 2, product=product)
                result = self.detect(image, grid, products=True, assets=SmallProductBank(self.assets),
                                     inventory=[{'templateId': 'log_conditioner', 'confidence': .99}])
                self.assertEqual(len(result['nodes']), 1)
                self.assertEqual(result['nodes'][0]['templateId'], 'log_pipe_conditioner')
                self.assertEqual(result['nodes'][0]['productIcon'], product)
                self.assertEqual(result['diagnostics'][0]['layerEvidence'],
                                 'recognized_product_factory_phase')

    def test_actual_factory_phases_map_solid_liquid_gas(self):
        factory = self.assets.factory_items
        self.assertEqual(factory['item_iron_ore']['phaseType'], 1)
        self.assertEqual(factory['item_liquid_water']['phaseType'], 2)
        self.assertEqual(factory['item_gas_inert']['phaseType'], 4)
        for iid, kind in [('item_iron_ore', 'item'), ('item_liquid_water', 'fluid'),
                          ('item_gas_inert', 'fluid')]:
            self.assertEqual(admission.product_layer([(.95, iid)], factory)['kind'], kind)

    def test_product_phase_ambiguity_and_same_phase_alternatives(self):
        factory = self.assets.factory_items
        self.assertIsNone(admission.product_layer([(.90, 'item_iron_ore'),
                                                   (.88, 'item_liquid_water')], factory))
        self.assertIsNone(admission.product_layer([(.79, 'item_liquid_water')], factory))
        self.assertIsNone(admission.product_layer([(.99, 'unknown_item')], factory))
        layer = admission.product_layer([(.90, 'item_liquid_water'),
                                          (.89, 'item_gas_inert')], factory)
        self.assertEqual(layer['kind'], 'fluid')

    def test_inventory_requires_one_confident_variant_without_count_assumptions(self):
        solid = {'templateId': 'log_conditioner', 'confidence': .99, 'count': None}
        liquid = {'templateId': 'log_pipe_conditioner', 'confidence': .99, 'count': 0}
        self.assertEqual(admission.inventory_layer([solid])['kind'], 'item')
        self.assertEqual(admission.inventory_layer([liquid])['kind'], 'fluid')
        self.assertIsNone(admission.inventory_layer([solid, liquid]))
        self.assertIsNone(admission.inventory_layer([{**solid, 'confidence': .95}]))
        self.assertIsNone(admission.inventory_layer([{**solid, 'alternatives': [
            {'templateId': 'log_pipe_conditioner', 'score': .985}]}]))
        self.assertIsNone(admission.inventory_layer([]))

    def resolve(self, lines, ambiguous=True):
        nodes = [{'templateId': 'log_conditioner', 'position': {'x': 3, 'z': 3}, 'direction': 0}]
        evidence = [{'nodeIndex': 0, 'templateId': 'log_conditioner',
                     'ambiguousAdmissionPort': ambiguous}]
        changes = admission.resolve_route_layers(nodes, evidence, copy.deepcopy(lines))
        return nodes, evidence, changes

    def test_direct_route_arrows_resolve_but_perpendicular_crossings_do_not(self):
        connected = {'x': 4, 'z': 3, 'kind': 'fluid', 'dir': 0, 'fromDir': 0,
                     'margin': .05, 'visibleFraction': 1.}
        nodes, evidence, changes = self.resolve([connected])
        self.assertEqual(nodes[0]['templateId'], 'log_pipe_conditioner')
        self.assertFalse(evidence[0]['ambiguousAdmissionPort'])
        self.assertEqual(len(changes), 1)
        for line in ({**connected, 'dir': 1, 'fromDir': 1},
                     {**connected, 'inferredFromConnectivity': True},
                     {**connected, 'visibleFraction': .5},
                     {**connected, 'margin': .001}):
            nodes, evidence, changes = self.resolve([line])
            self.assertEqual(nodes[0]['templateId'], 'log_conditioner')
            self.assertTrue(evidence[0]['ambiguousAdmissionPort'])
            self.assertEqual(changes, [])

    def test_conflicting_routes_remain_ambiguous_and_never_override_strong_evidence(self):
        fluid = {'x': 4, 'z': 3, 'kind': 'fluid', 'dir': 0, 'fromDir': 0,
                 'margin': .05, 'visibleFraction': 1.}
        item = {**fluid, 'kind': 'item'}
        nodes, evidence, changes = self.resolve([fluid, item])
        self.assertTrue(evidence[0]['ambiguousAdmissionPort'])
        self.assertEqual(changes, [])
        nodes, evidence, changes = self.resolve([fluid], ambiguous=False)
        self.assertEqual(nodes[0]['templateId'], 'log_conditioner')
        self.assertEqual(changes, [])


if __name__ == '__main__':
    unittest.main()
