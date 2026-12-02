"""Evidence for visually identical item/pipe admission ports.

Placement rules intentionally permit overlays. Detection must independently avoid
creating two devices from one glyph and mistaking grid lines for that glyph.
"""
from __future__ import annotations

import cv2
import numpy as np

try:
    from .assets import composite
except ImportError:
    from assets import composite

ADMISSION_PORTS = frozenset({"log_conditioner", "log_pipe_conditioner"})


def ink_support(image, rgba, x, y, cell, coverage=None, product_occluded=False):
    """Require actual dark sprite strokes, not correlation of a nearly flat grid.

    Correlation removes the mean/contrast; tiny antialias or compression noise on
    empty cells can score surprisingly well. Test original pixel values too.
    Badge-obscured matches retain only the same outer frame used by the matcher.
    """
    expected = cv2.cvtColor(composite(rgba), cv2.COLOR_BGR2GRAY)
    mask = ((rgba[:, :, 3] > 10) & (expected < 170)).astype(np.uint8)
    if product_occluded:
        cv2.circle(mask, (mask.shape[1] // 2, mask.shape[0] // 2), round(cell * .49), 0, -1)
    total = int(mask.sum())
    if total < 8:
        return 0.
    height, width = mask.shape
    best = 0.
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            px, py = x * cell + dx, y * cell + dy
            if px < 0 or py < 0 or px + width > image.shape[1] or py + height > image.shape[0]:
                continue
            visible = mask.astype(bool)
            if coverage is not None:
                visible &= coverage[py:py+height, px:px+width] > 0
            if visible.sum() < max(8, total * .5):
                continue
            patch = image[py:py+height, px:px+width]
            best = max(best, float(np.mean(patch[visible] < 170)))
    return best


def product_layer(choices, factory_items):
    """Resolve transport phase only when the opposite phase is clearly worse."""
    phases = {}
    for score, item_id in choices:
        phase = factory_items.get(item_id, {}).get("phaseType")
        if phase in (1, 2, 4):
            layer = "item" if phase == 1 else "fluid"
            phases[layer] = max(phases.get(layer, -1.), score)
    if not phases:
        return None
    layer = max(phases, key=phases.get)
    score = phases[layer]
    if score <= .8 or score - phases.get("fluid" if layer == "item" else "item", -1.) < .035:
        return None
    return {"kind": layer, "score": round(score, 5), "source": "recognized_product_factory_phase"}


def inventory_layer(inventory):
    """Use a single clearly recognized variant to break an identical-glyph tie.

    Inventory cannot create detections, override a product, or impose counts.
    Both variants being present (or a close icon match) leaves the type open.
    """
    present = set()
    for row in inventory or []:
        bid = row.get("templateId")
        if bid not in ADMISSION_PORTS or row.get("confidence", 0.) < .97:
            continue
        other = [a.get("score", 0.) for a in row.get("alternatives", [])
                 if a.get("templateId") in ADMISSION_PORTS and a.get("templateId") != bid]
        if other and row["confidence"] - max(other) < .015:
            continue
        present.add(bid)
    if len(present) != 1:
        return None
    return {"kind": "fluid" if "log_pipe_conditioner" in present else "item",
            "source": "unambiguous_inventory_variant"}


def template_id(kind):
    return "log_pipe_conditioner" if kind == "fluid" else "log_conditioner"


def resolve_route_layers(nodes, diagnostics, line_evidence):
    """Use actual matched adjacent flow, never synthesized connectivity or dark pixels.

    A perpendicular crossing is not a connection. Conflicting item/pipe evidence
    is left ambiguous; reliable product or inventory evidence is retained.
    """
    direct = {(r["x"], r["z"], r["kind"]): r for r in line_evidence
              if not r.get("inferredFromConnectivity") and r.get("margin", 0.) >= .012
              and r.get("visibleFraction", 1.) >= .9}
    evidence_by_index = {r.get("nodeIndex", i): r for i, r in enumerate(diagnostics)}
    changes = []
    for index, node in enumerate(nodes):
        if node["templateId"] not in ADMISSION_PORTS:
            continue
        evidence = evidence_by_index.get(index, {})
        if not evidence.get("ambiguousAdmissionPort"):
            continue
        x, z = node["position"]["x"], node["position"]["z"]
        kinds, signals = set(), []
        for side, (dx, dz) in enumerate(((1, 0), (0, 1), (-1, 0), (0, -1))):
            for kind in ("item", "fluid"):
                row = direct.get((x + dx, z + dz, kind))
                if row is None:
                    continue
                if row["dir"] == (side + 2) % 4 or row.get("fromDir", row["dir"]) == side:
                    kinds.add(kind)
                    signals.append(dict(row))
        evidence["admissionRouteEvidence"] = signals
        if len(kinds) != 1:
            continue
        before = node["templateId"]
        node["templateId"] = template_id(kinds.pop())
        evidence.update(templateId=node["templateId"], ambiguousAdmissionPort=False,
                        layerEvidence="visible_adjacent_route_arrows")
        changes.append({"nodeIndex": index, "before": before, "after": node["templateId"],
                        "source": "visible_adjacent_route_arrows", "signals": signals})
    return changes
