"""Pairwise device stacking shared by OCR selection, recovery and validation.

Keep admission overlap in sync with src/core/geometry.ts: either admission kind
may share cells with any different template, but identical admissions are duplicates.
Non-admission pairs retain their existing floor/logistics/warehouse rules.
"""
from __future__ import annotations

FLOOR_DEVICES = frozenset({"log_hongs_bus", "log_hongs_bus_source"})
WAREHOUSE_PORTS = frozenset({"loader_1", "unloader_1"})
ADMISSION_PORTS = frozenset({"log_conditioner", "log_pipe_conditioner"})


def can_stack(a, b, logistic_ids):
    if a != b and (a in ADMISSION_PORTS or b in ADMISSION_PORTS):
        return True
    return ((a in FLOOR_DEVICES and (b in logistic_ids or b in WAREHOUSE_PORTS))
            or (b in FLOOR_DEVICES and (a in logistic_ids or a in WAREHOUSE_PORTS)))


def rectangle_cells(x, z, width, depth):
    return {(x + dx, z + dz) for dx in range(width) for dz in range(depth)}


def node_cells(node, entities):
    size = entities[node["templateId"]]["range"]
    width, depth = size["width"], size["depth"]
    if node.get("direction", 0) % 2:
        width, depth = depth, width
    return rectangle_cells(node["position"]["x"], node["position"]["z"], width, depth)


class DeviceOccupancy:
    """Retain each occupant type, so a permitted pair never hides a third conflict."""

    def __init__(self, logistic_ids):
        self.logistic_ids = frozenset(logistic_ids)
        self.cells = {}

    def can_place(self, template_id, cells):
        return all(can_stack(template_id, other, self.logistic_ids)
                   for cell in cells for other in self.cells.get(cell, ()))

    def add(self, template_id, cells):
        for cell in cells:
            self.cells.setdefault(cell, set()).add(template_id)
