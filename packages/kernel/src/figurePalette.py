"""Runs the figure tools' cleanup.py (folder in env FIGURE_AI), but splits colors to the palette the picture was asked
for (env PALETTE="#rrggbb,..."), so a red heart on a tan bear keeps its own spool. Without PALETTE it is cleanup.py."""
import json
import os
import sys

import numpy as np

AI = os.environ["FIGURE_AI"]
sys.path.insert(0, AI)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import color_print
import figureSurface


JAGGED_LIMIT, DENT_LIMIT = 1.08, 0.001
# The figure tools remesh at 0.4 mm, which leaves nicks in creases and breaks thin lines. A finer mesh does not.
VOXEL, FINE_VOXEL = "max(0.4, max_mm / 240.0)", "max(0.22, max_mm / 360.0)"
W = np.array([0.55, 1.6, 1.6])  # Hue counts for more than lightness, so shading does not split a color.


def nearest_spool(lab):
    srgb = np.array([[int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)] for h in os.environ["PALETTE"].split(",")])
    linear = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    return (((lab * W)[:, None] - (color_print.oklab(linear) * W)[None]) ** 2).sum(-1).argmin(1)


def palette_groups(lab, area):
    nearest = nearest_spool(lab)
    used, labels = np.unique(nearest, return_inverse=True)
    accents = [i for i in range(len(used)) if area[labels == i].sum() <= color_print.MIN_SHARE * area.sum()]
    return labels, len(used), accents


surface = {}
write_3mf = color_print.write_3mf


def clean_3mf(path, vertices, faces, labels, hexes, rotation=None):
    """The same file, with each color border cut as a smooth curve instead of following the triangles."""
    vertices, faces, labels = np.asarray(vertices, float), np.asarray(faces, np.int64), np.asarray(labels)
    if not len(faces) or not len(vertices):
        write_3mf(path, vertices, faces, labels, hexes, rotation)
        return
    before = figureSurface.jaggedness(vertices, faces, labels)
    old_faces, old_labels = faces, labels
    vertices, faces, labels = figureSurface.round_borders(vertices, faces, labels)
    lost = figureSurface.lost_marks(vertices[:int(old_faces.max()) + 1], old_faces, old_labels, faces, labels)
    off, _smooth = figureSurface.dents(vertices, faces)
    surface.update(lost=lost, jaggedBefore=round(before, 3), jagged=round(figureSurface.jaggedness(vertices, faces, labels), 3),
                   dentShare=round(float((np.abs(off) > 0.12).mean()), 5))
    write_3mf(path, vertices, faces, labels, hexes, rotation)


color_print.write_3mf = clean_3mf
if os.environ.get("PALETTE"):
    color_print.group_colors = palette_groups
    # Name the spool that was asked for, not the baked texture's darker, shaded version of it.
    color_print.to_hex = lambda linear: os.environ["PALETTE"].split(",")[nearest_spool(color_print.oklab(np.asarray(linear)[None]))[0]].upper()
try:
    cleanup = os.path.join(AI, "cleanup.py")
    with open(cleanup, encoding="utf-8") as handle:
        source = handle.read()
    if VOXEL not in source:
        print("cleanup.py no longer names its mesh size; running it unchanged")
    exec(compile(source.replace(VOXEL, FINE_VOXEL), cleanup, "exec"), {"__name__": "__main__", "__file__": cleanup})
except SystemExit as exit_:
    if exit_.code:
        raise
# The automatic check: say so when borders still zigzag or the surface is still pitted.
if surface:
    path = sys.argv[sys.argv.index("--report") + 1]
    with open(path, encoding="utf-8") as handle:
        report = json.load(handle)
    report["surface"] = surface
    if surface["jagged"] > JAGGED_LIMIT:
        report["warnings"].append("color edges still look jagged; check them up close before printing")
    if surface["dentShare"] > DENT_LIMIT:
        report["warnings"].append("the surface still has small pits; check it up close before printing")
    if surface["lost"]:
        report["warnings"].append("a small color detail was lost; compare the model with the concept picture")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
