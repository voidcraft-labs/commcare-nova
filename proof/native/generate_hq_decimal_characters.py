"""Generate CPython 3.13 character rules used by HQ's Decimal reader."""
import json
import sys
import unicodedata

if sys.version_info[:2] != (3, 13) or unicodedata.unidata_version != "15.1.0":
    raise ValueError("Use the pinned CPython 3.13 with Unicode 15.1.0.")

digits = [(chr(i), unicodedata.decimal(chr(i), None)) for i in range(128, 0x110000)]
print(json.dumps({
    "source": "".join(char for char, value in digits if value is not None),
    "ascii": "".join(str(value) for _, value in digits if value is not None),
    "space": "".join(chr(i) for i in range(1, 0x110000) if chr(i).isspace()),
}, ensure_ascii=False, indent="\t"))
