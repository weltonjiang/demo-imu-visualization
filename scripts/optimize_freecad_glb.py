#!/usr/bin/env python3
"""Flatten the FreeCAD M2 export into a browser-friendly, aligned GLB.

FreeCAD exports thousands of tiny glTF primitives.  This preserves their
triangles and normals, bakes the assembly transforms, and groups them by
material so the web viewer can draw the complete connector geometry.

Usage: python3 scripts/optimize_freecad_glb.py [input.glb] [output.glb]
"""

from __future__ import annotations

import array
import copy
import json
import math
import struct
import sys
from collections import defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT.parent / "M2.glb"
OUTPUT = ROOT / "web/assets/qsm610zap-detailed.glb"


def pad4(data: bytes, fill: bytes = b"\0") -> bytes:
    return data + fill * (-len(data) % 4)


def multiply_quaternion(a, b):
    x, y, z, w = a
    X, Y, Z, W = b
    return (
        w * X + x * W + y * Z - z * Y,
        w * Y - x * Z + y * W + z * X,
        w * Z + x * Y - y * X + z * W,
        w * W - x * X - y * Y - z * Z,
    )


def rotate(q, v):
    x, y, z, w = q
    vx, vy, vz = v
    tx = 2 * (y * vz - z * vy)
    ty = 2 * (z * vx - x * vz)
    tz = 2 * (x * vy - y * vx)
    return (
        vx + w * tx + y * tz - z * ty,
        vy + w * ty + z * tx - x * tz,
        vz + w * tz + x * ty - y * tx,
    )


def load_glb(path: Path):
    data = path.read_bytes()
    magic, version, declared = struct.unpack_from("<4sII", data)
    if magic != b"glTF" or version != 2 or declared != len(data):
        raise ValueError("Expected a complete glTF 2.0 GLB")
    json_size, json_type = struct.unpack_from("<I4s", data, 12)
    if json_type != b"JSON":
        raise ValueError("GLB has no JSON chunk")
    document = json.loads(data[20 : 20 + json_size])
    bin_header = 20 + json_size
    bin_size, bin_type = struct.unpack_from("<I4s", data, bin_header)
    if bin_type != b"BIN\0":
        raise ValueError("GLB has no binary chunk")
    binary = memoryview(data)[bin_header + 8 : bin_header + 8 + bin_size]
    return document, binary


def accessor_bytes(document, binary, index, components, component_type):
    accessor = document["accessors"][index]
    view = document["bufferViews"][accessor["bufferView"]]
    if accessor["componentType"] != component_type or accessor["type"] != components:
        raise ValueError(f"Unexpected accessor format: {index}")
    item_size = 12 if components == "VEC3" else {5123: 2, 5125: 4}[component_type]
    if view.get("byteStride", item_size) != item_size:
        raise ValueError(f"Interleaved accessor is not supported: {index}")
    start = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
    end = start + accessor["count"] * item_size
    return binary[start:end]


def append_view(binary, views, data, target):
    offset = len(binary)
    binary.extend(pad4(data))
    views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(data), "target": target})
    return len(views) - 1


def main(source: Path, output: Path):
    document, source_binary = load_glb(source)
    if document.get("extensionsRequired"):
        raise ValueError("Unsupported required glTF extensions")

    groups = defaultdict(lambda: {
        "positions": array.array("f"), "normals": array.array("f"),
        "indices": array.array("I"), "min": [math.inf] * 3,
        "max": [-math.inf] * 3,
    })
    seen = set()

    def visit(node_index, parent_translation, parent_rotation, assembly_name, role=""):
        if node_index in seen:
            raise ValueError("Shared glTF nodes need distinct world transforms")
        seen.add(node_index)
        node = document["nodes"][node_index]
        if "matrix" in node or "scale" in node:
            raise ValueError("This FreeCAD export is expected to use translation and rotation only")
        local_translation = node.get("translation", (0, 0, 0))
        rotated_translation = rotate(parent_rotation, local_translation)
        translation = tuple(parent_translation[i] + rotated_translation[i] for i in range(3))
        rotation = multiply_quaternion(parent_rotation, node.get("rotation", (0, 0, 0, 1)))
        name = node.get("name", "")
        if name.startswith("QT0016202295_TCR12"):
            role = "Type-C"
        elif name.startswith("QT0016203233_H21602"):
            role = "HDMI"

        if "mesh" in node:
            for primitive in document["meshes"][node["mesh"]]["primitives"]:
                if primitive.get("mode", 4) != 4:
                    raise ValueError("Only triangle primitives are supported")
                material_index = primitive.get("material", 0)
                if material_index == 5:
                    # These flat, saturated-blue meshes are FreeCAD's raised
                    # lettering on the module covers. The real photographs
                    # already contain the correct printed labels.
                    continue
                if name.startswith(("SH603ZA-AP_COVER", "FCS960K-COVER")):
                    position_accessor = document["accessors"][primitive["attributes"]["POSITION"]]
                    spans = [position_accessor["max"][axis] - position_accessor["min"][axis]
                             for axis in range(3)]
                    if max(spans) < 0.003:
                        # The thousands of sub-3 mm fragments are embossed CAD
                        # text. Keep the larger cover surfaces and their edges.
                        continue
                part_role = role if role in ("Type-C", "HDMI") else ""
                if assembly_name.startswith("QT0016202201_C2542VD207PTC3PH"):
                    position_accessor = document["accessors"][primitive["attributes"]["POSITION"]]
                    low = position_accessor["min"]
                    high = position_accessor["max"]
                    bounds_min = [math.inf] * 3
                    bounds_max = [-math.inf] * 3
                    for bx in (low[0], high[0]):
                        for by in (low[1], high[1]):
                            for bz in (low[2], high[2]):
                                px, py, pz = rotate(rotation, (bx, by, bz))
                                aligned = (
                                    100 * (px + translation[0]) - 4.25,
                                    -100 * (pz + translation[2]) - 2.8,
                                    100 * (py + translation[1]) - 0.08,
                                )
                                for axis, value in enumerate(aligned):
                                    bounds_min[axis] = min(bounds_min[axis], value)
                                    bounds_max[axis] = max(bounds_max[axis], value)
                    narrow_face = (bounds_max[0] - bounds_min[0] < 0.18
                                   and bounds_max[1] - bounds_min[1] < 0.18)
                    part_role = "Header pins" if bounds_min[2] >= 0.335 and narrow_face else "Header housing"
                elif assembly_name.startswith("3PIN-HEADER003") and material_index in (6, 12, 20):
                    part_role = "UART pins"
                elif assembly_name.startswith("QT0016202832_PJ35A063"):
                    part_role = "Audio jack"
                elif assembly_name.startswith("QSM610ZAP-WFPI_V1-1_20260608") and material_index == 6:
                    part_role = "Board components"
                key = (material_index, part_role)
                group = groups[key]
                positions = accessor_bytes(document, source_binary,
                    primitive["attributes"]["POSITION"], "VEC3", 5126)
                normals = accessor_bytes(document, source_binary,
                    primitive["attributes"]["NORMAL"], "VEC3", 5126)
                index_accessor = document["accessors"][primitive["indices"]]
                index_type = index_accessor["componentType"]
                indices = accessor_bytes(document, source_binary,
                    primitive["indices"], "SCALAR", index_type)
                offset = len(group["positions"]) // 3
                for vertex in struct.iter_unpack("<fff", positions):
                    x, y, z = rotate(rotation, vertex)
                    x += translation[0]
                    y += translation[1]
                    z += translation[2]
                    # FreeCAD: metres, Y up, board along -Z.
                    # Web stage: 0.1 units/mm, Z up, board centred at origin.
                    aligned = (100 * x - 4.25, -100 * z - 2.8, 100 * y - 0.08)
                    group["positions"].extend(aligned)
                    for i, value in enumerate(aligned):
                        group["min"][i] = min(group["min"][i], value)
                        group["max"][i] = max(group["max"][i], value)
                for normal in struct.iter_unpack("<fff", normals):
                    x, y, z = rotate(rotation, normal)
                    group["normals"].extend((x, -z, y))
                code = {5123: "H", 5125: "I"}.get(index_type)
                if code is None:
                    raise ValueError(f"Unsupported index type: {index_type}")
                for (index,) in struct.iter_unpack("<" + code, indices):
                    group["indices"].append(offset + index)
        for child in node.get("children", []):
            visit(child, translation, rotation, assembly_name, role)

    scene = document["scenes"][document.get("scene", 0)]
    for root in scene["nodes"]:
        for child in document["nodes"][root].get("children", []):
            visit(child, (0, 0, 0), (0, 0, 0, 1), document["nodes"][child].get("name", ""))

    payload = bytearray()
    views, accessors, materials, primitives = [], [], [], []
    for (material_index, role), group in sorted(groups.items()):
        material = copy.deepcopy(document["materials"][material_index])
        material["name"] = f"CAD FreeCAD {material_index}" if not role else f"CAD {role}"
        pbr = material.setdefault("pbrMetallicRoughness", {})
        if role == "Header housing":
            pbr.update({
                "baseColorFactor": [0.00857, 0.01033, 0.01161, 1],
                "metallicFactor": 0.03,
                "roughnessFactor": 0.86,
            })
        elif role in ("Header pins", "UART pins"):
            pbr.update({
                "baseColorFactor": [0.50289, 0.54572, 0.57758, 1],
                "metallicFactor": 0.82,
                "roughnessFactor": 0.29,
            })
        elif role == "Board components":
            pbr.update({
                "baseColorFactor": [0.03071, 0.03689, 0.04231, 1],
                "metallicFactor": 0.16,
                "roughnessFactor": 0.64,
            })
        elif role == "Audio jack":
            pbr.update({
                "baseColorFactor": [0.012, 0.014, 0.016, 1],
                "metallicFactor": 0.03,
                "roughnessFactor": 0.88,
            })
        elif material_index == 8:
            # FreeCAD's cyan FCS960K cover is dark in the bottom photograph.
            pbr.update({
                "baseColorFactor": [0.055, 0.061, 0.066, 1],
                "metallicFactor": 0.18,
                "roughnessFactor": 0.72,
            })
        elif role in ("Type-C", "HDMI") or material_index == 6:
            pbr.update({
                "baseColorFactor": [0.3324515, 0.3762621, 0.4019778, 1],
                "metallicFactor": 0.55,
                "roughnessFactor": 0.38,
            })
        elif material_index in (15, 16):
            # FreeCAD marks the microSD socket insert and card body vivid blue.
            # They are dark plastic on the physical board; the shell stays metal.
            pbr.update({
                "baseColorFactor": [0.018, 0.022, 0.025, 1],
                "metallicFactor": 0.03,
                "roughnessFactor": 0.82,
            })
        else:
            pbr.setdefault("metallicFactor", 0.08)
            pbr.setdefault("roughnessFactor", 0.7)
        material["doubleSided"] = True
        materials.append(material)

        position_view = append_view(payload, views, group["positions"].tobytes(), 34962)
        normal_view = append_view(payload, views, group["normals"].tobytes(), 34962)
        index_view = append_view(payload, views, group["indices"].tobytes(), 34963)
        first = len(accessors)
        accessors.extend([
            {"bufferView": position_view, "componentType": 5126,
             "count": len(group["positions"]) // 3, "type": "VEC3",
             "min": group["min"], "max": group["max"]},
            {"bufferView": normal_view, "componentType": 5126,
             "count": len(group["normals"]) // 3, "type": "VEC3"},
            {"bufferView": index_view, "componentType": 5125,
             "count": len(group["indices"]), "type": "SCALAR"},
        ])
        primitives.append({
            "attributes": {"POSITION": first, "NORMAL": first + 1},
            "indices": first + 2, "material": len(materials) - 1,
        })

    optimized = {
        "asset": {"version": "2.0", "generator": "optimize_freecad_glb.py"},
        "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "QSM610ZAP-WFPI detailed PCBA"}],
        "meshes": [{"primitives": primitives}],
        "materials": materials,
        "buffers": [{"byteLength": len(payload)}],
        "bufferViews": views, "accessors": accessors,
    }
    json_chunk = pad4(json.dumps(optimized, separators=(",", ":")).encode(), b" ")
    binary_chunk = pad4(bytes(payload))
    total = 12 + 8 + len(json_chunk) + 8 + len(binary_chunk)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("wb") as stream:
        stream.write(struct.pack("<4sII", b"glTF", 2, total))
        stream.write(struct.pack("<I4s", len(json_chunk), b"JSON"))
        stream.write(json_chunk)
        stream.write(struct.pack("<I4s", len(binary_chunk), b"BIN\0"))
        stream.write(binary_chunk)
    print(f"{len(document['nodes'])} nodes -> 1; {sum(len(m['primitives']) for m in document['meshes'])} primitives -> {len(primitives)}")
    print(f"{source.stat().st_size / 1e6:.1f} MB -> {output.stat().st_size / 1e6:.1f} MB: {output}")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else SOURCE,
         Path(sys.argv[2]) if len(sys.argv) > 2 else OUTPUT)
