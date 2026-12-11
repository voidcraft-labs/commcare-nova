"""Generate the character rules of pinned CPython 3.13 for HQ's fuzzy query."""
import json
import sys
import unicodedata


def rules():
    if sys.version_info[:2] != (3, 13) or unicodedata.unidata_version != "15.1.0":
        raise ValueError("Use the pinned CPython 3.13 with Unicode 15.1.0.")
    sources, destinations, cased, ignorable = [], [], [], []
    for point in range(1, 0x110000):
        if 0xD800 <= point <= 0xDFFF:
            continue
        character = chr(point)
        lowered = character.lower()
        if lowered != character and len(lowered) == 1:
            sources.append(character)
            destinations.append(lowered)
        # Final sigma scans left past case-ignorable characters before it
        # looks for a cased character. These two calls isolate that rule.
        if (character + "Σ").lower().endswith("ς"):
            cased.append(point)
        elif ("A" + character + "Σ").lower().endswith("ς"):
            ignorable.append(point)
    return {
        "source": "".join(sources),
        "lowercase": "".join(destinations),
        "cased": "".join(map(chr, cased)),
        "ignorable": "".join(map(chr, ignorable)),
    }


if __name__ == "__main__":
    print(json.dumps(rules(), ensure_ascii=False, indent="\t"))
