"""Inspect a Blender source file and dump its structure as JSON.

Why this exists: the authoring decisions (which objects form the body, which object is one
wheel, whether clean pivots exist for doors/hood, which materials carry trademark badges)
must be made from real data, not from guessing at naming. The dump is also the audit trail
for the split step.

Run through the pipeline wrapper:
    yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/01-source-inspect.ts

Blender arguments after `--`:
    argv[1] source .blend path
    argv[2] output JSON path

Every measurement is taken in the source file's own units plus the scene unit scale, so the
report can tell whether the source is metres or centimetres.
"""

import json
import math
import sys

import bpy
from mathutils import Vector


def vec(values):
    """Round a vector to millimetres so the JSON report stays readable."""
    return [round(float(value), 5) for value in values]


def world_bbox(obj):
    """World-space axis-aligned bounds of an evaluated object, or None when empty."""
    matrix = obj.matrix_world
    corners = [matrix @ Vector(corner) for corner in obj.bound_box]
    if not corners:
        return None
    minimum = [min(corner[axis] for corner in corners) for axis in range(3)]
    maximum = [max(corner[axis] for corner in corners) for axis in range(3)]
    return {"min": vec(minimum), "max": vec(maximum)}


def local_bbox(obj):
    """Object-space bounds (pre-transform), used to judge pivot placement."""
    corners = [Vector(corner) for corner in obj.bound_box]
    if not corners:
        return None
    minimum = [min(corner[axis] for corner in corners) for axis in range(3)]
    maximum = [max(corner[axis] for corner in corners) for axis in range(3)]
    return {"min": vec(minimum), "max": vec(maximum)}


def mesh_stats(obj):
    """Vertex/triangle/polygon counts plus material slot names for a mesh object."""
    data = obj.data
    data.calc_loop_triangles()
    return {
        "vertices": len(data.vertices),
        "polygons": len(data.polygons),
        "triangles": len(data.loop_triangles),
        "materialSlots": [slot.material.name if slot.material else None for slot in obj.material_slots],
        "uvLayers": [layer.name for layer in data.uv_layers],
        "hasCustomNormals": bool(getattr(data, "has_custom_normals", False)),
        "shapeKeys": len(getattr(data, "shape_keys").key_blocks) if getattr(data, "shape_keys", None) else 0,
    }


def object_record(obj):
    """Full description of one object: transform, geometry, modifiers, animation."""
    record = {
        "name": obj.name,
        "type": obj.type,
        "parent": obj.parent.name if obj.parent else None,
        "parentType": obj.parent_type if obj.parent else None,
        "collection": [collection.name for collection in obj.users_collection],
        "location": vec(obj.location),
        "rotationMode": obj.rotation_mode,
        "rotationEuler": vec(obj.rotation_euler),
        "rotationQuaternion": vec(obj.rotation_quaternion),
        "scale": vec(obj.scale),
        "dimensions": vec(obj.dimensions),
        "matrixWorld": [round(float(value), 5) for row in obj.matrix_world for value in row],
        "localBounds": local_bbox(obj),
        "worldBounds": world_bbox(obj),
        "visible": not obj.hide_render,
        "modifiers": [{"name": modifier.name, "type": modifier.type} for modifier in obj.modifiers],
        "vertexGroups": [group.name for group in obj.vertex_groups],
        "animation": None,
        "constraints": [{"name": constraint.name, "type": constraint.type} for constraint in obj.constraints],
    }

    # Animation data: actions and their frame ranges matter because any source animation
    # would be baked into the component export and confuse the authored clip contract.
    animation = obj.animation_data
    if animation:
        action = animation.action
        record["animation"] = {
            "action": action.name if action else None,
            "frameRange": [float(action.frame_start), float(action.frame_end)] if action else None,
            "drivers": len(animation.drivers),
            "nlaTracks": [track.name for track in animation.nla_tracks],
        }

    if obj.type == "MESH":
        record.update(mesh_stats(obj))
    if obj.type == "ARMATURE":
        record["bones"] = [bone.name for bone in obj.data.bones]
    if obj.type == "EMPTY":
        record["emptyDisplay"] = obj.empty_display_type
    return record


def scene_record(scene):
    """Scene-level settings plus object list and material/image inventory."""
    record = {
        "name": scene.name,
        "unitSystem": scene.unit_settings.system,
        "unitScale": scene.unit_settings.scale_length,
        "frameRange": [float(scene.frame_start), float(scene.frame_end)],
        "fps": scene.render.fps,
        "engine": scene.render.engine,
        "objects": [object_record(obj) for obj in scene.objects],
        "collections": [collection.name for collection in bpy.data.collections],
    }

    materials = []
    for material in bpy.data.materials:
        node_records = []
        if material.use_nodes and material.node_tree:
            for node in material.node_tree.nodes:
                node_record = {"name": node.name, "type": node.bl_idname, "label": node.label}
                if node.bl_idname == "ShaderNodeTexImage" and node.image:
                    node_record["image"] = node.image.name
                    node_record["imagePath"] = node.image.filepath
                if node.bl_idname == "ShaderNodeBsdfPrincipled":
                    # Only the factors we care about for PBR pack decisions.
                    node_record["metallic"] = round(float(node.inputs["Metallic"].default_value), 4)
                    node_record["roughness"] = round(float(node.inputs["Roughness"].default_value), 4)
                    node_record["alpha"] = round(float(node.inputs["Alpha"].default_value), 4)
                node_records.append(node_record)
        materials.append(
            {
                "name": material.name,
                "useNodes": material.use_nodes,
                "blendMethod": getattr(material, "surface_render_method", None),
                "nodes": node_records,
            }
        )
    record["materials"] = materials

    images = []
    for image in bpy.data.images:
        images.append(
            {
                "name": image.name,
                "filepath": image.filepath,
                "absPath": bpy.path.abspath(image.filepath),
                "size": [int(image.size[0]), int(image.size[1])],
                "packed": bool(image.packed_file),
                "colorspace": image.colorspace_settings.name,
                "exists": bool(image.has_data) or bool(image.packed_file),
            }
        )
    record["images"] = images
    return record


def main():
    """Entry point: open the given .blend and write the structure dump."""
    argv = sys.argv
    separator = argv.index("--") if "--" in argv else len(argv)
    args = argv[separator + 1 :]
    if len(args) < 2:
        raise SystemExit("usage: inspect_source.py -- <source.blend> <output.json>")

    source_path, output_path = args[0], args[1]
    bpy.ops.wm.open_mainfile(filepath=source_path)

    report = {
        "source": source_path,
        "blenderVersion": bpy.app.version_string,
        "scenes": [scene_record(scene) for scene in bpy.data.scenes],
        "objectCount": len(bpy.data.objects),
        "meshObjectCount": sum(1 for obj in bpy.data.objects if obj.type == "MESH"),
        "totalTriangles": 0,
    }

    # Aggregate triangle count across every mesh object in every scene.
    for obj in bpy.data.objects:
        if obj.type == "MESH":
            obj.data.calc_loop_triangles()
            report["totalTriangles"] += len(obj.data.loop_triangles)

    with open(output_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    print(f"[inspect_source] wrote {output_path} ({report['objectCount']} objects, {report['totalTriangles']} tris)")


main()
