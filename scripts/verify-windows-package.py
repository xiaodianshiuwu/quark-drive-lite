"""Compare a portable build with the executable unpacked by Tauri NSIS."""

from pathlib import Path
from struct import unpack_from
import sys


def read_x64_payload(path):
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

    # Bundling may update the PE checksum without changing the application payload.
    checksum = optional_header + 64
    data[checksum:checksum + 4] = bytes(4)
    return data


if len(sys.argv) != 3:
    raise SystemExit("Usage: verify-windows-package.py portable.exe installed.exe")
portable = read_x64_payload(sys.argv[1])
installed = read_x64_payload(sys.argv[2])
portable_marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
if portable.count(portable_marker) != 1:
    raise SystemExit("Expected one unpatched Tauri bundle marker in the portable file")
offset = portable.index(portable_marker)
# Match the documented in-place transformation. Other references to NSS in the code are retained.
portable[offset:offset + len(portable_marker)] = b"__TAURI_BUNDLE_TYPE_VAR_NSS"
if portable != installed:
    raise SystemExit("Unexpected differences between portable and installed executables")
print("Compared x64 executables after normalizing Tauri's bundle marker and PE checksum")
