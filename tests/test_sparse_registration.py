"""Sparse registration guards using rendered grids and known camera positions.

Run: .venv-desktop/Scripts/python.exe -m unittest discover -s tests -p test_sparse_registration.py -v
"""
from __future__ import annotations

import copy
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from scripts.ocr import stitch


PITCH = 64.
WIDTH, HEIGHT = 3072, 192


def render_grid(position, pitch=64, structure=False):
    """Render the viewport of a world grid, independently of registration math."""
    x, y = np.indices((HEIGHT, WIDTH))[::-1]
    wx, wy = x + position[0], y + position[1]
    image = np.full((HEIGHT, WIDTH, 3), 238, np.uint8)
    image[((wx - 11) % pitch == 0) | ((wy - 17) % pitch == 0)] = 220
    if structure:
        # Dark machine faces in the common area of every tested viewport.
        image[(wx >= 2100) & (wx < 2450) & (wy >= 35) & (wy < 150)] = 40
    return image


class SparseRegistrationTests(unittest.TestCase):
    def setUp(self):
        self.positions = np.array([[0., 0.], [300., 0.], [600., 0.], [2000., 0.]])
        self.images = [render_grid(p) for p in self.positions]
        self.masks = [np.full(im.shape[:2], 255, np.uint8) for im in self.images]
        # The viewport/thumb ratio overstates displacement by 4.17%.
        self.priors = self.positions / .96
        self.scroll_scale = np.ones(2)
        self.grids = {
            i: {"cell_size": PITCH, "phase_in_reference": (([11, 17] - p) % PITCH).tolist()}
            for i, p in enumerate(self.positions)
        }
        self.geometries = [{
            "bounds": [0, 0, WIDTH, HEIGHT],
            "horizontal_thumb": [float(p[0]), HEIGHT, WIDTH, 5],
            "vertical_thumb": [WIDTH, float(p[1]), 5, HEIGHT],
            "scrolls": [True, False],
        } for p in self.priors]
        # Independently measured, structurally verified anchor translations.
        self.edges = [{"i": i, "j": j, "shift": (self.positions[j] - self.positions[i]).tolist(),
                       "inliers": 80, "photometric_error": 0., "overlap_samples": 500}
                      for i, j in ((0, 1), (1, 2), (0, 2))]

    def connect(self, **changes):
        args = dict(images=self.images, masks=self.masks, geometries=self.geometries,
                    pitch=PITCH, grids=self.grids, priors=self.priors,
                    scroll_scale=self.scroll_scale, edges=self.edges)
        args.update(changes)
        return stitch._connect_grid_views(**args)

    def target_edges(self, edges):
        return [e for e in edges if e["j"] == 3]

    def test_calibration_recovers_drift_larger_than_one_cell(self):
        self.assertGreater(self.priors[3, 0] - self.positions[3, 0], PITCH)
        recovered = self.target_edges(self.connect())
        self.assertTrue(recovered, "Sparse frame must connect to pixel-verified anchors")
        for edge in recovered:
            np.testing.assert_allclose(edge["shift"], self.positions[3] - self.positions[edge["i"]], atol=.01)
        self.assertTrue(any(e["i"] == 0 for e in recovered), "Exercise the >one-cell drift baseline")

    def test_each_moving_axis_needs_independent_support(self):
        priors = self.priors.copy()
        priors[3, 1] = 100.
        self.assertEqual(self.connect(priors=priors), [])

    def test_half_cell_alias_is_rejected(self):
        priors = self.priors.copy()
        priors[3, 0] += PITCH / 2 / .96
        self.assertFalse(self.target_edges(self.connect(priors=priors)))

    def test_structural_mismatch_is_not_treated_as_blank_overlap(self):
        images = [render_grid(p, structure=True) for p in self.positions]
        images[3] = render_grid(self.positions[3])  # Missing machine, identical underlying grid.
        # Establish that this is structural disagreement, not absent overlap.
        photo, samples = stitch._photometric_error(images[0], images[3], self.masks[0], self.masks[3], self.positions[3])
        self.assertGreaterEqual(samples, 100)
        self.assertGreater(photo, 27)
        self.assertFalse(self.target_edges(self.connect(images=images)))

    def test_missing_grid_cannot_supply_a_bridge(self):
        self.assertEqual(self.connect(grids={}), [])
        grids = {i: g for i, g in self.grids.items() if i != 3}
        self.assertFalse(self.target_edges(self.connect(grids=grids)))

    def test_changed_zoom_is_rejected(self):
        grids = copy.deepcopy(self.grids)
        grids[3]["cell_size"] = 70.
        images = self.images.copy()
        images[3] = render_grid(self.positions[3], pitch=70)
        self.assertFalse(self.target_edges(self.connect(images=images, grids=grids)))

    def test_incorrect_phase_fails_pixel_validation(self):
        grids = copy.deepcopy(self.grids)
        grids[3]["phase_in_reference"][0] += 8.
        self.assertFalse(self.target_edges(self.connect(grids=grids)))

    def test_smooth_blank_pixels_do_not_validate_a_grid(self):
        images = [np.full_like(im, 238) for im in self.images]
        self.assertFalse(self.target_edges(self.connect(images=images)))

    def test_masked_out_overlap_cannot_validate_a_bridge(self):
        masks = [m.copy() for m in self.masks]
        masks[3][:] = 0
        self.assertFalse(self.target_edges(self.connect(masks=masks)))

    def test_register_joins_a_blank_view_to_real_sift_anchors(self):
        images = [im.copy() for im in self.images]
        rng = np.random.default_rng(20261025)
        texture = rng.integers(30, 190, (100, 220), dtype=np.uint8)
        texture = np.repeat(texture[:, :, None], 3, axis=2)
        for i, position in enumerate(self.positions[:3]):
            x = int(780 - position[0])
            images[i][45:145, x:x+220] = texture
        poses, edges = stitch.register(images, self.masks, self.geometries, PITCH, grids=self.grids)
        np.testing.assert_allclose(poses, self.positions, atol=.15)
        self.assertTrue(any(e.get("method") == "calibrated-scrollbar-grid" and e["j"] == 3 for e in edges))
        self.assertTrue(any(e.get("method") != "calibrated-scrollbar-grid" for e in edges))

    def test_all_featureless_moving_frames_fail_closed(self):
        class NoFeatures:
            def detectAndCompute(self, image, mask):
                return [], None

        with patch.object(cv2, "SIFT_create", return_value=NoFeatures()):
            with self.assertRaisesRegex(ValueError, "reliable overlap|disconnected"):
                stitch.register(self.images, self.masks, self.geometries, PITCH, grids=self.grids)


if __name__ == "__main__":
    unittest.main()
