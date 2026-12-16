"""
Blender probe for one imported CC0 source asset (T38).

Why this exists: Poly Haven model downloads are production scenes exported to
glTF, not single clean meshes. A file can contain LOD levels, several variants of
the same asset, helper empties and multiple materials. The decimate stage must
therefore *measure* the file before choosing what to keep, rather than assuming a
node layout. This script imports one .gltf, writes a report of every object
(name, triangles, material slots, dimensions, UV/normal presence) plus the same
for every glTF scene, and exits. It is the read-only companion to
`decimate_asset.py`.

Run (always through the pipeline, which pins the isolated Blender env):
    blender --background --factory-startup --python-exit-code 1 \
        --python scripts/probe_asset.py -- --spec <probe.json>

Spec:  { "gltf": "<path>", "report": "<path>" }
Report: { "objects": [...], "totals": {...}, "scenes": [...] }
"""

import json
import sys
import os

import bpy


def read_args():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("probe_asset.py: no -- arguments")
    args = argv[argv.index("--") + 1:]
    spec_path = args[args.index("--spec") + 1]
    with open(spec_path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def triangles_of(mesh_object):
    # Count the evaluated triangle count: glTF import keeps triangles, but a
    # modifier or an n-gon face would otherwise be miscounted.
    mesh = mesh_object.data
    if mesh is None:
        return 0
    return sum(max(0, len(polygon.vertices) - 2) for polygon in mesh.polygons)


def main():
    spec = read_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    gltf = spec["gltf"]
    if not os.path.exists(gltf):
        raise SystemExit(f"probe_asset.py: missing {gltf}")
    bpy.ops.import_scene.gltf(filepath=gltf)

    objects = []
    for obj in bpy.data.objects:
        entry = {
            "name": obj.name,
            "type": obj.type,
            "parent": obj.parent.name if obj.parent else None,
            "hidden": bool(obj.hide_get()),
            "dimensions": [round(value, 4) for value in obj.dimensions],
            "scale": [round(value, 6) for value in obj.scale],
        }
        if obj.type == "MESH":
            mesh = obj.data
            entry.update(
                {
                    "triangles": triangles_of(obj),
                    "vertices": len(mesh.vertices),
                    "materials": [slot.material.name if slot.material else None for slot in obj.material_slots],
                    "uv_layers": [layer.name for layer in mesh.uv_layers],
                    "has_custom_normals": mesh.has_custom_normals,
                }
            )
        objects.append(entry)

    scenes = []
    for scene in bpy.data.scenes:
        scenes.append(
            {
                "name": scene.name,
                "objects": [obj.name for obj in scene.objects],
            }
        )

    mesh_objects = [entry for entry in objects if entry["type"] == "MESH"]
    report = {
        "gltf": gltf,
        "objects": objects,
        "scenes": scenes,
        "collections": [collection.name for collection in bpy.data.collections],
        "materials": [material.name for material in bpy.data.materials],
        "totals": {
            "objects": len(objects),
            "meshObjects": len(mesh_objects),
            "triangles": sum(entry["triangles"] for entry in mesh_objects),
            "vertices": sum(entry["vertices"] for entry in mesh_objects),
        },
        "blender": bpy.app.version_string,
    }
    with open(spec["report"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=4)


main()
