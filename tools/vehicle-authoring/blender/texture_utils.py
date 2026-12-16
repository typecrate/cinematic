"""Shared texture helpers for the vehicle authoring scripts.

Runs inside Blender's Python (numpy is bundled with Blender 4.5, verified 1.26.4).

Why the pixel work happens here rather than in TypeScript: the sources are PNG/JPEG, and Node
in this repo has no image decoder (no sharp/canvas/pngjs). Blender already contains decoders for
both, and numpy makes the channel packing cheap. The *writer* below is hand-rolled so the exact
8-bit values written are the ones computed — Blender's own save path applies the image
datablock's colour management and would re-encode colour and non-colour maps differently.

Colour convention (verified empirically against ffmpeg for a byte sRGB PNG): `Image.pixels`
returns raw stored byte values divided by 255, with no colour-space conversion. Colour maps are
therefore sRGB-encoded on disk and must be decoded/encoded explicitly; non-colour maps
(normal/ORM) are linear data and are copied verbatim.
"""

import os
import struct
import zlib

import bpy
import numpy as np


# --- colour space ------------------------------------------------------------------


def srgb_to_linear(values):
    """Decode sRGB-encoded floats (0..1) to linear light."""
    return np.where(values <= 0.04045, values / 12.92, ((values + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(values):
    """Encode linear light (0..1) as sRGB floats."""
    return np.where(values <= 0.0031308, values * 12.92, 1.055 * (values ** (1 / 2.4)) - 0.055)


# --- IO ---------------------------------------------------------------------------


def write_png(path, array):
    """Write an HxWx3 or HxWx4 uint8 array as an 8-bit PNG with a local encoder."""
    if array.dtype != np.uint8:
        raise TypeError("write_png expects uint8 data")
    height, width, channels = array.shape
    color_type = {3: 2, 4: 6}[channels]

    # PNG scanlines: filter byte 0 followed by raw pixel bytes, one row at a time.
    raw = bytearray()
    for row in range(height):
        raw.append(0)
        raw.extend(array[row].tobytes())

    def chunk(tag, payload):
        body = tag + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    with open(path, "wb") as handle:
        handle.write(b"\x89PNG\r\n\x1a\n")
        handle.write(chunk(b"IHDR", header))
        handle.write(chunk(b"IDAT", zlib.compress(bytes(raw), 9)))
        handle.write(chunk(b"IEND", b""))


def load_pixels(path):
    """Decode a PNG/JPEG through Blender into an HxWx4 float32 array of raw stored values."""
    image = bpy.data.images.load(path, check_existing=False)
    width, height = image.size
    if width == 0 or height == 0:
        bpy.data.images.remove(image)
        raise ValueError(f"load_pixels: {path} decoded to {width}x{height} (file missing or unreadable)")
    buffer = np.empty(width * height * 4, dtype=np.float32)
    image.pixels.foreach_get(buffer)
    bpy.data.images.remove(image)
    return buffer.reshape(height, width, 4), width, height


def index_textures(root):
    """Map every file's basename under `root` to its absolute path."""
    index = {}
    for directory, _subdirectories, files in os.walk(root):
        for name in files:
            index.setdefault(os.path.basename(name), os.path.join(directory, name))
    return index


def resize_box(array, target_width, target_height):
    """Downscale by an integer box filter (all our sources are exact powers of two)."""
    height, width = array.shape[0], array.shape[1]
    if (width, height) == (target_width, target_height):
        return array
    if width % target_width != 0 or height % target_height != 0:
        raise ValueError(f"resize_box: {width}x{height} → {target_width}x{target_height} is not an integer ratio")
    factor_y = height // target_height
    factor_x = width // target_width
    reshaped = array.reshape(target_height, factor_y, target_width, factor_x, array.shape[2])
    return reshaped.mean(axis=(1, 3))


# --- channel packing ---------------------------------------------------------------


def compose_base_color(base_pixels, ao_pixels, size, tint=None):
    """Base colour = sRGB decode → (× AO) → (× tint) → sRGB encode, resized to `size`.

    AO is multiplied in linear light because the shipped material has no way to express the
    source's AO-mix node; the tint is applied in linear light for the same reason (it stays
    physically consistent with the factor it replaces).
    """
    linear = srgb_to_linear(base_pixels[:, :, :3])
    if ao_pixels is not None:
        ao = resize_box(ao_pixels, base_pixels.shape[1], base_pixels.shape[0])[:, :, :1]
        linear = linear * ao
    if tint is not None:
        linear = linear * np.array(tint, dtype=np.float32)
    resized = resize_box(linear, size, size)
    encoded = np.clip(linear_to_srgb(np.clip(resized, 0.0, 1.0)), 0.0, 1.0)
    return (encoded * 255.0 + 0.5).astype(np.uint8)


def compose_orm(ao_pixels, roughness_pixels, metallic_pixels, size, default_metallic=0.0):
    """Pack occlusion(R) / roughness(G) / metallic(B) into one linear texture."""
    orm = np.ones((size, size, 3), dtype=np.float32)
    if ao_pixels is not None:
        orm[:, :, 0] = resize_box(ao_pixels, size, size)[:, :, 0]
    if roughness_pixels is not None:
        orm[:, :, 1] = resize_box(roughness_pixels, size, size)[:, :, 0]
    if metallic_pixels is not None:
        orm[:, :, 2] = resize_box(metallic_pixels, size, size)[:, :, 0]
    else:
        orm[:, :, 2] = default_metallic
    return (np.clip(orm, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def compose_normal(normal_pixels, size):
    """Resize and renormalise a tangent-space normal map.

    A box filter shrinks the XY components, so a resized normal map must be renormalised or
    the shading flattens. `NormalGL` (OpenGL, +Y up) is kept as-is: glTF uses the same
    convention, unlike DirectX's `NormalDX` variant.
    """
    resized = resize_box(normal_pixels, size, size)[:, :, :3]
    vector = resized * 2.0 - 1.0
    length = np.linalg.norm(vector, axis=2, keepdims=True)
    length[length == 0] = 1.0
    vector = vector / length
    encoded = np.clip(vector * 0.5 + 0.5, 0.0, 1.0)
    return (encoded * 255.0 + 0.5).astype(np.uint8)


def compose_emission(pixels, size):
    """Resize a lamp/emissive colour map into an 8-bit sRGB-encoded RGB array.

    Emissive maps are colour data, so they are copied as stored rather than transformed; only
    the resolution is bounded.
    """
    resized = resize_box(pixels, size, size)[:, :, :3]
    return (np.clip(resized, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
