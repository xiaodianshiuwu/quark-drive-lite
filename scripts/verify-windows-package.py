"""Compare a portable build with the executable unpacked by Tauri NSIS."""

from pathlib import Path
from struct import unpack_from
import sys


def portable_form(path, marker):
    data = bytearray(Path(path).read_bytes())
    if data[:2] != b"MZ":
        raise ValueError("Invalid DOS header")
    pe_offset, = unpack_from("<I", data, 0x3C)
    if data[pe_offset:pe_offset + 4] != b"PE\x00\x00":
        raise ValueError("Invalid PE header")
    machine, = unpack_from("<H", data, pe_offset + 4)
    optional_header = pe_offset + 24
    magic, = unpack_from("<H", data, optional_header)
    if machine != 0x8664 or magic != 0x20B:
        raise ValueError("Expected an x64 PE32+ executable")

    # Bundle type affects Tauri's runtime behavior. The bundler may also set the PE checksum.
    if data.count(marker) != 1:
        raise ValueError("Expected one Tauri bundle type marker")
    checksum = optional_header + 64
    data[checksum:checksum + 4] = b"\x00" * 4
    return data.replace(marker, b"__TAURI_BUNDLE_TYPE_VAR_UNK", 1)


if len(sys.argv) != 3:
    raise SystemExit("Usage: verify-windows-package.py portable.exe installed.exe")
portable = portable_form(sys.argv[1], b"__TAURI_BUNDLE_TYPE_VAR_UNK")
installed = portable_form(sys.argv[2], b"__TAURI_BUNDLE_TYPE_VAR_NSS")
if portable != installed:
    raise SystemExit("Unexpected differences between portable and installed executables")
print("Compared x64 executables after normalizing Tauri's bundle marker and PE checksum")
