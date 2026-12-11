"""Capture the pinned native Search parser and CPython character tables."""
import importlib.metadata
import json
import sys
import unicodedata

from eulxml.xpath.core import NODE_TYPES, OPERATOR_FORCERS, parser
from eulxml.xpath.lexrules import NCNAME_REGEX, operator_names

if (
    importlib.metadata.version("eulxml") != "1.1.3"
    or sys.version_info[:2] != (3, 13)
    or unicodedata.unidata_version != "15.1.0"
):
    raise ValueError("Use HQ's eulxml 1.1.3 and the pinned CPython 3.13.")

unprintable = []
was_printable = True
for point in range(0x110000):
    printable = chr(point).isprintable()
    if printable != was_printable:
        unprintable.append(point)
        was_printable = printable
if not was_printable:
    unprintable.append(0x110000)

print(json.dumps({
    "actions": [parser.action[i] for i in range(len(parser.action))],
    "gotos": [parser.goto.get(i, {}) for i in range(len(parser.action))],
    "productions": [[p.name, p.len, p.func] for p in parser.productions],
    "nameToken": NCNAME_REGEX,
    "operatorForcers": sorted(OPERATOR_FORCERS),
    "operatorNames": operator_names,
    "nodeTypes": sorted(NODE_TYPES),
    "decimalStarts": [p for p in range(0x110000) if unicodedata.decimal(chr(p), -1) == 0],
    "unprintable": unprintable,
}, ensure_ascii=False, indent="\t"))
