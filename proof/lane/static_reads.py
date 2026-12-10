"""What a served reader's test reads that a run without the readers can hold it to: its fixtures and its corpus files.

A pull request's lane runs without the served readers (``proof.lane.readers``),
so a test of Formplayer, the Web Apps client or a device is collected and then
deselected (``proof/conftest.py::pytest_collection_modifyitems``), and a fault
only its setup or its first line would meet waits for the night that runs
it. Two such faults reached main that way: a test that asked for a fixture its
package does not define, and a test that read a file its corpus document does
not hold. Each is decided by what the test's own source names, with no reader
started, so the lane holds every test to both:

- ``unresolved_fixtures``: each name a collected item's fixture closure holds
  that pytest finds no fixture for where the item stands, which is the name
  its setup would stop on (``fixture '<name>' not found``). A direct
  parametrization's argument and ``request`` are pytest's own and resolve.
- ``corpus_reads``: each file a test module of ``READER_PACKAGES`` reads
  beside a corpus document (``<document>.root / "<file>"``), named by the
  document and the file. A document is named where the test takes it from a
  package's documents by a literal id or a module constant
  (``android_documents["targeted-hidden-column"]``), and a read made by a
  helper of the module (``_restored(document)``) is the caller's read of the
  document it passes. A read the source does not name both of is returned
  with ``None`` for what it leaves unnamed, which the lane refuses, so a read
  can never slip past the check by being spelled another way.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
from pathlib import Path

PROOF_DIR = Path(__file__).resolve().parent.parent
# The packages whose tests start a served reader and read corpus documents' files.
READER_PACKAGES = ("android", "formplayer", "webapps")
# pytest's own argument for the requesting test, which no fixture defines.
_REQUEST = "request"


def unresolved_fixtures(items) -> list[tuple[str, str]]:
    """``(node id, name)`` for each fixture a collected item asks for, directly or through another fixture, that
    pytest finds no definition of where the item stands."""
    found = []
    for item in items:
        info = getattr(item, "_fixtureinfo", None)
        if info is None:
            continue
        callspec = getattr(item, "callspec", None)
        parametrized = set(callspec.params) if callspec is not None else set()
        for name in info.names_closure:
            if name == _REQUEST or name in parametrized or info.name2fixturedefs.get(name):
                continue
            found.append((item.nodeid, name))
    return found


def refuse_unresolved_fixtures(items) -> None:
    """Stop the collection where any item asks for a fixture pytest cannot find (``unresolved_fixtures``), naming
    each, before a run without the readers deselects the ones that start a reader."""
    import pytest

    missing = unresolved_fixtures(items)
    if missing:
        raise pytest.UsageError(
            "These tests ask for a fixture that no conftest.py where they stand defines, so each would stop at its"
            " setup with \"fixture not found\", and a run without the readers would never start it to show that:\n"
            + "\n".join(f"  {node} asks for {name!r}" for node, name in missing)
            + "\nAsk for the fixture the test's own package defines, or define it in that package's conftest.py."
        )


@dataclass(frozen=True)
class CorpusRead:
    """One file a test reads beside a corpus document: where (``module::function`` and line), and the document
    and the file its source names, ``None`` where it names none."""

    where: str
    line: int
    document: str | None
    file: str | None


def _constants(module: ast.Module) -> dict[str, str]:
    """The module's own string constants, by name (``DOCUMENT = "targeted-empty-list-no-english"``)."""
    found = {}
    for node in module.body:
        if (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        ):
            found[node.targets[0].id] = node.value.value
    return found


def _named_document(node: ast.expr, constants: dict[str, str]) -> str | None:
    """The document id ``node`` takes from a package's documents (``<x>documents[<id>]``), or None."""
    if not (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name)):
        return None
    if not node.value.id.endswith("documents"):
        return None
    key = node.slice
    if isinstance(key, ast.Constant) and isinstance(key.value, str):
        return key.value
    if isinstance(key, ast.Name):
        return constants.get(key.id)
    return None


def _file_reads(function: ast.FunctionDef):
    """Each ``<subject>.root / <file>`` in ``function``: ``(subject, file or None, line)``."""
    for node in ast.walk(function):
        if (
            isinstance(node, ast.BinOp)
            and isinstance(node.op, ast.Div)
            and isinstance(node.left, ast.Attribute)
            and node.left.attr == "root"
        ):
            right = node.right
            named = right.value if isinstance(right, ast.Constant) and isinstance(right.value, str) else None
            yield node.left.value, named, node.lineno


def _parameters(function: ast.FunctionDef) -> list[str]:
    arguments = function.args
    return [argument.arg for argument in (*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs)]


def corpus_reads(path: Path) -> list[CorpusRead]:
    """Every corpus file the test functions of the module at ``path`` read, through the module's own helpers too."""
    module = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    constants = _constants(module)
    functions = {node.name: node for node in module.body if isinstance(node, ast.FunctionDef)}
    relative = path.relative_to(PROOF_DIR.parent).as_posix() if path.is_relative_to(PROOF_DIR.parent) else str(path)

    # What each helper reads of the document a parameter holds: {helper: {parameter: {(file, line)}}}, to a fixed
    # point, so a helper that hands its parameter to another helper reads what that one reads.
    through: dict[str, dict[str, set[tuple[str | None, int]]]] = {name: {} for name in functions}
    changed = True
    while changed:
        changed = False
        for name, function in functions.items():
            parameters = set(_parameters(function))
            held = through[name]
            for subject, file, line in _file_reads(function):
                if isinstance(subject, ast.Name) and subject.id in parameters:
                    if (file, line) not in held.setdefault(subject.id, set()):
                        held[subject.id].add((file, line))
                        changed = True
            for call, argument, callee_parameter in _helper_arguments(function, functions):
                if isinstance(argument, ast.Name) and argument.id in parameters:
                    for read in through[call].get(callee_parameter, ()):
                        if read not in held.setdefault(argument.id, set()):
                            held[argument.id].add(read)
                            changed = True

    found = []
    for name, function in functions.items():
        if not name.startswith("test_"):
            continue
        where = f"{relative}::{name}"
        bound = _bindings(function, constants)
        for subject, file, line in _file_reads(function):
            found.append(CorpusRead(where, line, _subject_document(subject, bound, constants), file))
        for call, argument, callee_parameter in _helper_arguments(function, functions):
            for file, line in sorted(through[call].get(callee_parameter, ()), key=lambda read: read[1]):
                found.append(CorpusRead(where, line, _subject_document(argument, bound, constants), file))
    return found


def _bindings(function: ast.FunctionDef, constants: dict[str, str]) -> dict[str, str | None]:
    """Each local name ``function`` binds, to the document id it takes, or None where any binding of it names
    none (a name bound twice to two documents names neither)."""
    bound: dict[str, str | None] = {}
    for node in ast.walk(function):
        targets = []
        if isinstance(node, ast.Assign):
            targets = [(target, node.value) for target in node.targets]
        elif isinstance(node, (ast.For, ast.comprehension, ast.With, ast.withitem)):
            target = getattr(node, "target", None) or getattr(node, "optional_vars", None)
            if target is not None:
                targets = [(target, None)]
        for target, value in targets:
            for name in (n.id for n in ast.walk(target) if isinstance(n, ast.Name)):
                document = _named_document(value, constants) if value is not None and target is not None else None
                if name in bound and bound[name] != document:
                    bound[name] = None
                else:
                    bound[name] = document
    for parameter in _parameters(function):
        bound[parameter] = None
    return bound


def _subject_document(subject: ast.expr, bound: dict[str, str | None], constants: dict[str, str]) -> str | None:
    if isinstance(subject, ast.Name):
        return bound.get(subject.id)
    return _named_document(subject, constants)


def _helper_arguments(function: ast.FunctionDef, functions: dict[str, ast.FunctionDef]):
    """Each argument ``function`` hands a helper of its module: ``(helper, argument, the helper's parameter)``."""
    for node in ast.walk(function):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in functions):
            continue
        callee = functions[node.func.id]
        parameters = _parameters(callee)
        for position, argument in enumerate(node.args):
            if position < len(parameters) and not isinstance(argument, ast.Starred):
                yield callee.name, argument, parameters[position]
        for keyword in node.keywords:
            if keyword.arg in parameters:
                yield callee.name, keyword.value, keyword.arg


def reader_test_modules(proof_dir: Path = PROOF_DIR) -> list[Path]:
    """The test modules of ``READER_PACKAGES``."""
    return sorted(path for package in READER_PACKAGES for path in (proof_dir / package).glob("test_*.py"))
