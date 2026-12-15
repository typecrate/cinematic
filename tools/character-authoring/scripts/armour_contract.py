"""T24 armour contract record for the cinematic knight pipeline.

The authoritative interface is the positional API implemented by the tracked
package module `tools/character-authoring/armour.py` and called by
`scripts/generate_character.py`:

    build_knight_armour(body, armature, materials, config) -> list[bpy.types.Object]

`body` is a temporary merged clothed-surface fit proxy at final ground height;
`armature` is the export rig; `materials` maps steel/steel_dark/rivet/leather;
`config` is the `recipe.armour.config` dict. The legacy T23 context-dict shape is
gone and must not be reintroduced. Returned objects are named `Armour_*` by the
module and renamed `KnightBase_Armour_*` by the caller.

The helpers below are import-safe (they do not import `armour.py` or `bpy`) and
are kept for lightweight recipe/result checks.
"""

ARMOUR_FUNCTION = "build_knight_armour"
ARMOUR_MODULE = "tools/character-authoring/armour.py"
COMPONENT_PREFIX = "KnightBase"
ARMOUR_NODE_PREFIX = "KnightBase_Armour_"
ARMATURE_NAME = "KnightBase"
BODY_NODE = "KnightBase_Body"
HEAD_NODE = "KnightBase_Head"
SOURCE_BODY_NODE = "KnightBase_BodyFull"
HEIGHT_M = 1.7
FRONT_AXIS = "-Y"
UNITS = "metres"


def describe_call_contract():
    """Return the exact call shape consumed by `generate_character.py`."""
    return {
        "call": "build_knight_armour(body, armature, materials, config)",
        "body": BODY_NODE + " (temporary merged fit proxy; never exported)",
        "armature": ARMATURE_NAME,
        "materials": "dict[str, bpy.types.Material] (steel, steel_dark, rivet, leather)",
        "config": "dict (recipe.armour.config)",
        "returns": "list[bpy.types.Object]",
        "height_m": HEIGHT_M,
        "front_axis": FRONT_AXIS,
        "units": UNITS,
    }


def validate_armour_result(objects, armature):
    """Cheap contract validation; returns human-readable errors."""
    errors = []
    if not isinstance(objects, list) or not objects:
        return ["build_knight_armour must return a non-empty object list"]
    for obj in objects:
        if getattr(obj, "type", None) != "MESH":
            errors.append(f"armour object is not a mesh: {getattr(obj, 'name', obj)}")
            continue
        if not obj.name.startswith(ARMOUR_NODE_PREFIX):
            errors.append(f"armour object has unstable name: {obj.name}")
        modifier = next((item for item in obj.modifiers if getattr(item, "type", None) == "ARMATURE"), None)
        if modifier is None or modifier.object != armature:
            errors.append(f"armour object is not skinned to {ARMATURE_NAME}: {obj.name}")
    return errors
