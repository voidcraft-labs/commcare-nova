"""What a served reader's test reads that a run without the readers can hold it to: its fixtures and its corpus files.

A pull request's lane runs without the served readers (``proof.lane.readers``),
so a test of Formplayer, the Web Apps client or a device is collected and then
deselected (``proof/conftest.py::pytest_collection_modifyitems``), and a fault
only its setup or its first line would meet waits for the night that runs
it. Two such faults reached main that way: a test that asked for a fixture its
package does not define, and a test that read a file its corpus document does
not hold. Each is decided by what the test's own source names, with no reader
started, so the lane holds every test to both.

Fixtures (``unresolved_fixtures``, ``unspelled_fixture_requests``): each name
a collected item's fixture closure holds that pytest finds no fixture for
where the item stands, which is the name its setup would stop on (``fixture
'<name>' not found``), and each name the item's module or one of its fixtures
asks for by ``request.getfixturevalue("<name>")``, held the same way. A direct
parametrization's argument and ``request`` are pytest's own and resolve. A
``getfixturevalue`` whose argument is not a literal name, or that is reached
other than by calling it, names no fixture the check can hold, so it is
refused where it is written.

Corpus files (``analyze``): every use of a corpus document's directory
(``<document>.root``) in the modules the readers' tests are written in
(``held_modules``: each module of ``READER_PACKAGES``, tests, helpers and
``conftest.py`` alike, and ``proof/conftest.py``), in module functions, class
methods, ``async`` functions and statements outside any function, is either
a read the check names both halves of, or refused where it is written. A read is ``<document>.root / "<file>"``
(more literal segments may follow), where the document is taken from a
package's documents by a literal id or a module constant
(``android_documents["targeted-hidden-column"]``) and ``<file>`` is a literal
or a module constant; asking whether the path exists (``.exists()``,
``.is_file()``, ``.is_dir()``) is no read. A read a helper makes of a
document one of its parameters holds is the caller's read of the document it
hands that parameter, followed to a fixed point through each function of
those modules the check can name at the call: one of the module's own, one
imported by name, a function of an imported module, or a method of the
caller's own class (``self._restored(document)``). Each other spelling is
refused, naming the file and line: the directory kept in a name (``root =
document.root``), handed to a call (``Path(document.root, "x")``, a helper
that takes the directory), or used another way
(``document.root.joinpath("x")``); a document the source does not name (a
fixture's value, a parameter no followed call hands a document, a name bound
to two documents); a file name that is not literal; and a module the check
cannot parse, in which it could see no read.

What the check does not hold, so that only a reader's night meets a fault
there:

- The lane's own modules outside the readers' packages (``proof.observe``,
  ``proof.hq``, ``proof.store``, ``proof.checks``): a document a test hands
  one of them is not followed into it. Their reads branch on the document's
  kind as it runs (``proof.observe.publish.create_authored`` reads
  ``authored/`` only for an app made in CommCare HQ, and the readers'
  helpers call it only for one), which no reading of the source can decide:
  followed, it names ``authored`` as read beside every Nova document a
  reader's helper serves, which never reads it. Where a kind requires a
  file, ``proof.checks.corpus`` requires it of that kind
  (``Document.authored``, ``CorpusLayoutError``).
- A document handed to a callable the check cannot name at the call (a method
  of an object, a callable held in a variable, a class) is not followed.
- A read made through the corpus document's own accessors
  (``proof.checks.corpus.Document``'s properties, an export's ``body_path``)
  rather than ``.root``: each names the file it reads and raises
  ``CorpusLayoutError`` where the document lacks it.
- A document's directory reached without the attribute spelled ``.root``
  (``getattr(document, "root")``, ``vars(document)``).
- A path a read keeps in a name and joins further (``directory =
  document.root / "authored"``, then ``directory / "app.json"``): the check
  holds the part spelled beside ``.root`` (``authored``), not what is joined
  to it later.
"""

from __future__ import annotations

import ast
import inspect
import textwrap
from dataclasses import dataclass, field
from pathlib import Path

PROOF_DIR = Path(__file__).resolve().parent.parent
# The packages whose tests start a served reader and read corpus documents' files.
READER_PACKAGES = ("android", "formplayer", "webapps")
# pytest's own argument for the requesting test, which no fixture defines.
_REQUEST = "request"
# What asks whether a path exists rather than reading it.
_PROBES = frozenset({"exists", "is_file", "is_dir"})
_FIXTURE_VALUE = "getfixturevalue"
# The name a module's own statements outside any function are analyzed under.
_LOADED = "<module>"

_HOW_TO_READ = (
    "Spell the read as <document>.root / \"<file>\", with the document taken from a package's documents by a"
    " literal id or a module constant (android_documents[\"targeted-hidden-column\"]), in the test or in a helper"
    " the test calls by name with that document."
)


# ---------------------------------------------------------------------------------------------------------------
# Fixtures


def unresolved_fixtures(items) -> list[tuple[str, str]]:
    """``(node id, name)`` for each fixture a collected item asks for, directly, through another fixture, or by
    ``request.getfixturevalue("<name>")`` in its module or one of its fixtures, that pytest finds no definition of
    where the item stands."""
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
        asked = sorted({name for name, _where in _fixture_requests(item) if name is not None})
        for name in asked:
            if name == _REQUEST or name in parametrized or name in info.names_closure:
                continue
            if not item.session._fixturemanager.getfixturedefs(name, item):
                found.append((item.nodeid, name))
    return found


def unspelled_fixture_requests(items) -> list[tuple[str, str]]:
    """``(node id, where)`` for each ``getfixturevalue`` in an item's module or one of its fixtures whose name its
    source does not spell (no single literal argument, or reached other than by a call)."""
    found = []
    for item in items:
        if getattr(item, "_fixtureinfo", None) is None:
            continue
        for where in sorted({where for name, where in _fixture_requests(item) if name is None}):
            found.append((item.nodeid, where))
    return found


def refuse_unresolved_fixtures(items) -> None:
    """Stop the collection where any item asks for a fixture pytest cannot find (``unresolved_fixtures``) or asks
    for one by a name its source does not spell (``unspelled_fixture_requests``), naming each, before a run
    without the readers deselects the ones that start a reader."""
    import pytest

    missing = unresolved_fixtures(items)
    unspelled = unspelled_fixture_requests(items)
    said = []
    if missing:
        said.append(
            "These tests ask for a fixture that no conftest.py where they stand defines, so each would stop at its"
            " setup (or at its request.getfixturevalue) with \"fixture not found\", and a run without the readers"
            " would never start it to show that:\n"
            + "\n".join(f"  {node} asks for {name!r}" for node, name in missing)
            + "\nAsk for the fixture the test's own package defines, or define it in that package's conftest.py."
        )
    if unspelled:
        said.append(
            "These tests reach a request.getfixturevalue whose fixture name is not written as one literal string,"
            " so no run without the readers can tell whether the fixture exists where the test stands:\n"
            + "\n".join(f"  {node} reaches the one at {where}" for node, where in unspelled)
            + "\nCall request.getfixturevalue(\"<name>\") with the name written out, or ask for the fixture as an"
            " argument of the test."
        )
    if said:
        raise pytest.UsageError("\n\n".join(said))


_PARSED: dict[str, ast.AST | None] = {}


def _parsed_file(path: str) -> ast.AST | None:
    if path not in _PARSED:
        try:
            _PARSED[path] = ast.parse(Path(path).read_text(encoding="utf-8"), filename=path)
        except (OSError, SyntaxError, ValueError):
            _PARSED[path] = None
    return _PARSED[path]


_REQUESTS_OF: dict[object, tuple] = {}


def _requests_in(tree: ast.AST, path: str, offset: int = 0) -> tuple:
    """``(name or None, "path:line")`` for each ``getfixturevalue`` in ``tree``: the literal name it is called
    with, or None where its source spells none."""
    found = []
    calls = {id(node.func) for node in ast.walk(tree) if isinstance(node, ast.Call)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and node.attr == _FIXTURE_VALUE:
            where = f"{path}:{node.lineno + offset}"
            if id(node) not in calls:
                found.append((None, where))
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == _FIXTURE_VALUE:
            where = f"{path}:{node.lineno + offset}"
            argument = node.args[0] if len(node.args) == 1 and not node.keywords else None
            if isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                found.append((argument.value, where))
            else:
                found.append((None, where))
    return tuple(found)


def _module_requests(path: str) -> tuple:
    key = ("module", path)
    if key not in _REQUESTS_OF:
        tree = _parsed_file(path)
        _REQUESTS_OF[key] = () if tree is None else _requests_in(tree, _shown(path))
    return _REQUESTS_OF[key]


def _function_requests(function) -> tuple:
    key = ("function", id(function))
    if key not in _REQUESTS_OF:
        found: tuple = ()
        try:
            lines, first = inspect.getsourcelines(function)
            path = inspect.getsourcefile(function) or "<unknown>"
            found = _requests_in(ast.parse(textwrap.dedent("".join(lines))), _shown(path), first - 1)
        except (OSError, TypeError, SyntaxError):
            found = ()
        _REQUESTS_OF[key] = found
    return _REQUESTS_OF[key]


def _shown(path: str) -> str:
    """``path`` relative to the repository where it is under it."""
    try:
        return Path(path).resolve().relative_to(PROOF_DIR.parent).as_posix()
    except ValueError:
        return path


def _fixture_requests(item) -> list[tuple[str | None, str]]:
    """What ``item``'s module and the fixtures of its closure ask for by ``getfixturevalue``."""
    found = []
    path = getattr(item, "path", None)
    if path is not None and str(path).endswith(".py"):
        found.extend(_module_requests(str(path)))
    info = item._fixtureinfo
    for name in info.names_closure:
        for definition in info.name2fixturedefs.get(name) or ():
            function = getattr(definition, "func", None)
            if function is not None:
                found.extend(_function_requests(function))
    return found


# ---------------------------------------------------------------------------------------------------------------
# Corpus files


@dataclass(frozen=True)
class CorpusRead:
    """One file a reader test reads beside a corpus document: where (the ``module::function`` that names the
    document, and the line there), the document and the file its source names (``None`` where it names none),
    and the line of the read itself (``read_at``, ``path:line``), which a helper may make."""

    where: str
    line: int
    document: str | None
    file: str | None
    read_at: str = ""


@dataclass(frozen=True)
class Refusal:
    """A use of a corpus document's directory the check cannot hold, where it is written, and why."""

    where: str
    line: int
    said: str


@dataclass
class Analysis:
    reads: list[CorpusRead] = field(default_factory=list)
    refusals: list[Refusal] = field(default_factory=list)


_Function = ast.FunctionDef | ast.AsyncFunctionDef


@dataclass
class _Module:
    name: str
    relative: str
    tree: ast.Module
    held: bool
    constants: dict[str, str]
    functions: dict[str, _Function]
    # The class a method is a method of, by the method's qualified name.
    classes: dict[str, str]
    # Each name the module imports: (module, attribute or None).
    imports: dict[str, tuple[str, str | None]]
    parents: dict[int, ast.AST]


def _constants(module: ast.Module) -> dict[str, str]:
    """The module's own string constants, by name (``DOCUMENT = "targeted-empty-list-no-english"``)."""
    found = {}
    for node in module.body:
        target, value = None, None
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        elif isinstance(node, ast.AnnAssign):
            target, value = node.target, node.value
        if isinstance(target, ast.Name) and isinstance(value, ast.Constant) and isinstance(value.value, str):
            found[target.id] = value.value
    return found


def _module_imports(tree: ast.Module, name: str, package: bool) -> dict[str, tuple[str, str | None]]:
    """Each name ``tree`` binds by an import, anywhere in it (a function's own imports too)."""
    found = {}
    parts = name.split(".")
    here = parts if package else parts[:-1]
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname:
                    found[alias.asname] = (alias.name, None)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = here[: len(here) - (node.level - 1)] if node.level > 1 else here
                origin = ".".join([*base, *([node.module] if node.module else [])])
            else:
                origin = node.module or ""
            for alias in node.names:
                found[alias.asname or alias.name] = (origin, alias.name)
    return found


class _Index:
    """The modules under ``root`` (a ``proof`` directory), parsed as they are asked for."""

    def __init__(self, root: Path, held: set[Path]):
        self.root = root
        self.held = {path.resolve() for path in held}
        self._modules: dict[str, _Module | None] = {}
        # Why a module could not be read: (its path, the line, what Python said).
        self.unread: dict[str, tuple[str, int, str]] = {}

    def path_of(self, name: str) -> Path | None:
        parts = name.split(".")
        if parts[0] != self.root.name:
            return None
        base = self.root.parent.joinpath(*parts)
        for candidate in (base.with_suffix(".py"), base / "__init__.py"):
            if candidate.is_file():
                return candidate
        return None

    def name_of(self, path: Path) -> str:
        relative = path.resolve().relative_to(self.root.parent.resolve()).with_suffix("")
        parts = list(relative.parts)
        if parts[-1] == "__init__":
            parts.pop()
        return ".".join(parts)

    def module(self, name: str) -> _Module | None:
        if name in self._modules:
            return self._modules[name]
        path = self.path_of(name)
        self._modules[name] = None if path is None else self._load(name, path)
        return self._modules[name]

    def _load(self, name: str, path: Path) -> _Module | None:
        try:
            relative = path.resolve().relative_to(self.root.parent.resolve()).as_posix()
        except ValueError:
            relative = str(path)
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except SyntaxError as error:
            self.unread[name] = (relative, error.lineno or 1, error.msg)
            return None
        except (OSError, ValueError) as error:
            self.unread[name] = (relative, 1, str(error))
            return None
        functions: dict[str, _Function] = {}
        classes: dict[str, str] = {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                functions[node.name] = node
            elif isinstance(node, ast.ClassDef):
                for member in node.body:
                    if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        functions[f"{node.name}.{member.name}"] = member
                        classes[f"{node.name}.{member.name}"] = node.name
        # What the module runs as it loads, and each class body's own statements, read as one function of no
        # parameters, so a document's directory used outside any function is held too.
        loaded = [
            statement
            for node in tree.body
            for statement in (
                [member for member in node.body if not isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef))]
                if isinstance(node, ast.ClassDef)
                else [] if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else [node]
            )
        ]
        if loaded:
            functions[_LOADED] = ast.FunctionDef(
                name=_LOADED,
                args=ast.arguments(posonlyargs=[], args=[], kwonlyargs=[], kw_defaults=[], defaults=[]),
                body=loaded,
                decorator_list=[],
                lineno=1,
            )
        parents = {id(child): parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        return _Module(
            name=name,
            relative=relative,
            tree=tree,
            held=path.resolve() in self.held,
            constants=_constants(tree),
            functions=functions,
            classes=classes,
            imports=_module_imports(tree, name, path.name == "__init__.py"),
            parents=parents,
        )


def _parameters(function: _Function) -> list[str]:
    arguments = function.args
    names = [argument.arg for argument in (*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs)]
    if arguments.vararg:
        names.append(arguments.vararg.arg)
    if arguments.kwarg:
        names.append(arguments.kwarg.arg)
    return names


def _literal(node: ast.expr, constants: dict[str, str]) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return constants.get(node.id)
    return None


def _named_document(node: ast.expr | None, constants: dict[str, str]) -> str | None:
    """The document id ``node`` takes from a package's documents (``<x>documents[<id>]``), or None."""
    if not (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name)):
        return None
    if not node.value.id.endswith("documents"):
        return None
    return _literal(node.slice, constants)


def _rooted_at(node: ast.expr) -> str | None:
    """The name an expression is reached from through attributes, subscripts and calls (``document`` of
    ``document.edit``), or None."""
    while True:
        if isinstance(node, ast.Name):
            return node.id
        if isinstance(node, (ast.Attribute, ast.Subscript)):
            node = node.value
        elif isinstance(node, ast.Call):
            node = node.func
        else:
            return None


def _through_parameter(node: ast.expr, parameters, constants: dict[str, str]) -> str | None:
    """The parameter of its function ``node`` is reached from, or None: a document the source names
    (``android_documents["targeted-hidden-column"]``) is the caller's own, even where the documents are a
    parameter (a fixture)."""
    if _named_document(node, constants) is not None:
        return None
    rooted = _rooted_at(node)
    return rooted if rooted in parameters else None


@dataclass(frozen=True)
class _Use:
    """A ``.root`` in a function: its subject, the file a read spells beside it (``None`` where it spells none,
    ``escape`` where it is no read at all), and where."""

    subject: ast.expr
    file: str | None
    escape: str | None
    line: int


def _uses(module: _Module, function: _Function):
    """Each ``.root`` in ``function``: a read (``<subject>.root / "<file>"``, more literal segments joined), a
    probe of its existence (skipped), or an escape described in the words of its spelling."""
    for node in ast.walk(function):
        if not (isinstance(node, ast.Attribute) and node.attr == "root" and isinstance(node.ctx, ast.Load)):
            continue
        parent = module.parents.get(id(node))
        if isinstance(parent, ast.BinOp) and isinstance(parent.op, ast.Div) and parent.left is node:
            segments, top = [], parent
            first = _literal(parent.right, module.constants)
            if first is not None:
                segments.append(first)
                while True:
                    above = module.parents.get(id(top))
                    if not (isinstance(above, ast.BinOp) and isinstance(above.op, ast.Div) and above.left is top):
                        break
                    more = _literal(above.right, module.constants)
                    if more is None:
                        break
                    segments.append(more)
                    top = above
            above = module.parents.get(id(top))
            caller = module.parents.get(id(above)) if above is not None else None
            if (
                isinstance(above, ast.Attribute)
                and above.attr in _PROBES
                and isinstance(caller, ast.Call)
                and caller.func is above
            ):
                continue
            yield _Use(node.value, "/".join(segments) if segments else None, None, node.lineno)
            continue
        yield _Use(node.value, None, _escape_said(node, parent), node.lineno)


def _escape_said(node: ast.Attribute, parent: ast.AST | None) -> str:
    spelled = ast.unparse(node)
    if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
        return f"keeps {spelled} in a name"
    if isinstance(parent, ast.Call) and parent.func is not node:
        return f"hands {spelled} to {ast.unparse(parent.func)}()"
    if isinstance(parent, ast.keyword):
        return f"hands {spelled} to a call as {parent.arg}="
    if isinstance(parent, ast.Attribute):
        return f"calls .{parent.attr} on {spelled}"
    if isinstance(parent, ast.BinOp) and isinstance(parent.op, ast.Div) and parent.left is node:
        return f"joins {spelled} to {ast.unparse(parent.right)}, which is not a literal file name"
    return f"uses {spelled} as {ast.unparse(parent)[:80] if parent is not None else 'it is'}"


def _bindings(function: _Function, constants: dict[str, str]) -> dict[str, str | None]:
    """Each local name ``function`` binds, to the document id it takes, or None where any binding of it names
    none (a name bound twice to two documents names neither)."""
    bound: dict[str, str | None] = {}
    for node in ast.walk(function):
        targets = []
        if isinstance(node, ast.Assign):
            targets = [(target, node.value) for target in node.targets]
        elif isinstance(node, (ast.AnnAssign, ast.NamedExpr)):
            targets = [(node.target, node.value)]
        elif isinstance(node, ast.AugAssign):
            targets = [(node.target, None)]
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension, ast.withitem)):
            target = getattr(node, "target", None) or getattr(node, "optional_vars", None)
            if target is not None:
                targets = [(target, None)]
        for target, value in targets:
            for name in (n.id for n in ast.walk(target) if isinstance(n, ast.Name)):
                document = _named_document(value, constants) if isinstance(target, ast.Name) else None
                if name in bound and bound[name] != document:
                    bound[name] = None
                else:
                    bound[name] = document
    for parameter in _parameters(function):
        bound[parameter] = None
    return bound


Key = tuple[str, str]


@dataclass
class _Summary:
    """What a function does with the document each of its parameters may hold: the reads it makes of it
    (``(file, line, path)``), and the escapes (``(line, path, said)``), its own and its callees'."""

    reads: dict[str, set] = field(default_factory=dict)
    escapes: dict[str, set] = field(default_factory=dict)


def _callee(index: _Index, module: _Module, qualname: str, call: ast.Call) -> tuple[Key, int] | None:
    """The function of a held module ``call`` calls, where the check can name it, and how many of its leading
    parameters the call does not pass (a method's own)."""
    found = _named_callee(index, module, qualname, call)
    if found is None or not index.module(found[0][0]).held:
        return None
    return found


def _named_callee(index: _Index, module: _Module, qualname: str, call: ast.Call) -> tuple[Key, int] | None:
    func = call.func
    if isinstance(func, ast.Name):
        if func.id in module.functions:
            return (module.name, func.id), 0
        imported = module.imports.get(func.id)
        if imported is not None and imported[1] is not None:
            origin = index.module(imported[0])
            if origin is not None and imported[1] in origin.functions:
                return (origin.name, imported[1]), 0
        return None
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        owner = func.value.id
        own_class = module.classes.get(qualname)
        if owner in ("self", "cls") and own_class is not None:
            method = f"{own_class}.{func.attr}"
            if method in module.functions:
                return (module.name, method), 1
            return None
        imported = module.imports.get(owner)
        if imported is None:
            return None
        origin_name = imported[0] if imported[1] is None else f"{imported[0]}.{imported[1]}"
        origin = index.module(origin_name)
        # A module's own functions are keyed by their bare names, its classes' methods by dotted ones.
        if origin is not None and func.attr in origin.functions:
            return (origin.name, func.attr), 0
    return None


def _handed(function: _Function, call: ast.Call, skipped: int, callee: _Function):
    """Each argument ``call`` hands ``callee``: ``(argument, the callee's parameter)``."""
    parameters = _parameters(callee)
    positional = [argument.arg for argument in (*callee.args.posonlyargs, *callee.args.args)][skipped:]
    for position, argument in enumerate(call.args):
        if isinstance(argument, ast.Starred):
            break
        if position < len(positional):
            yield argument, positional[position]
    for keyword in call.keywords:
        if keyword.arg is not None and keyword.arg in parameters:
            yield keyword.value, keyword.arg


def analyze(modules: list[Path], root: Path = PROOF_DIR) -> Analysis:
    """Every corpus read the functions of ``modules`` (under ``root``, a ``proof`` directory) make, through
    every function they call by a name the check can follow, and every use of a document's directory the check
    cannot hold (the module docstring)."""
    index = _Index(root, set(modules))
    names = [index.name_of(path) for path in modules]
    held = [module for module in (index.module(name) for name in names) if module is not None]
    analysis = Analysis()
    for name in names:
        if name in index.unread:
            where, line, said = index.unread[name]
            # A module the check cannot parse is one it cannot see a read in, so it is refused rather than skipped.
            analysis.refusals.append(Refusal(where, line, f"cannot be read as Python ({said}), so nothing it reads is seen"))
    summaries: dict[Key, _Summary] = {}
    # The calls into each function a summarized function makes: {callee: {(caller, argument)}}.
    callers: dict[Key, list[tuple[Key, ast.expr, str, int]]] = {}
    pending = [(module.name, qualname) for module in held for qualname in module.functions]
    reached: set[Key] = set(pending)
    while pending:
        key = pending.pop()
        module = index.module(key[0])
        function = module.functions[key[1]]
        summaries.setdefault(key, _Summary())
        for node in ast.walk(function):
            if not isinstance(node, ast.Call):
                continue
            found = _callee(index, module, key[1], node)
            if found is None:
                continue
            callee_key, skipped = found
            callee_module = index.module(callee_key[0])
            callee = callee_module.functions[callee_key[1]]
            for argument, parameter in _handed(function, node, skipped, callee):
                callers.setdefault(callee_key, []).append((key, argument, parameter, node.lineno))
            if callee_key not in reached:
                reached.add(callee_key)
                pending.append(callee_key)

    # Each function's own uses, by the parameter they are reached through.
    own: dict[Key, list[tuple[str | None, _Use]]] = {}
    for key in summaries:
        module = index.module(key[0])
        function = module.functions[key[1]]
        parameters = set(_parameters(function))
        uses = []
        for use in _uses(module, function):
            uses.append((_through_parameter(use.subject, parameters, module.constants), use))
        own[key] = uses
        summary = summaries[key]
        for parameter, use in uses:
            if parameter is None:
                continue
            exact = isinstance(use.subject, ast.Name)
            if use.escape is None:
                summary.reads.setdefault(parameter, set()).add(
                    (use.file, use.line, module.relative, exact)
                )
            else:
                summary.escapes.setdefault(parameter, set()).add((use.line, module.relative, use.escape))

    # A parameter handed on to a callee's parameter does what the callee does with it, to a fixed point.
    changed = True
    while changed:
        changed = False
        for callee_key, calls in callers.items():
            callee = summaries.get(callee_key)
            if callee is None:
                continue
            for caller_key, argument, parameter, _line in calls:
                caller_module = index.module(caller_key[0])
                caller_function = caller_module.functions[caller_key[1]]
                rooted = _through_parameter(argument, _parameters(caller_function), caller_module.constants)
                if rooted is None:
                    continue
                exact = isinstance(argument, ast.Name)
                summary = summaries[caller_key]
                for file, line, path, read_exact in callee.reads.get(parameter, ()):
                    read = (file, line, path, read_exact and exact)
                    if read not in summary.reads.setdefault(rooted, set()):
                        summary.reads[rooted].add(read)
                        changed = True
                for escape in callee.escapes.get(parameter, ()):
                    if escape not in summary.escapes.setdefault(rooted, set()):
                        summary.escapes[rooted].add(escape)
                        changed = True

    handed: set[tuple[Key, str]] = set()
    for callee_key, calls in callers.items():
        for caller_key, argument, parameter, line in calls:
            caller_module = index.module(caller_key[0])
            caller_function = caller_module.functions[caller_key[1]]
            handed.add((callee_key, parameter))
            if _through_parameter(argument, _parameters(caller_function), caller_module.constants) is not None:
                # The caller's own parameter: what the callee does with it is the caller's (the fixed point).
                continue
            if not caller_module.held:
                continue
            callee = summaries[callee_key]
            reads, escapes = callee.reads.get(parameter, ()), callee.escapes.get(parameter, ())
            if not reads and not escapes:
                continue
            where = f"{caller_module.relative}::{caller_key[1]}"
            document = _subject_document(argument, _bindings(caller_function, caller_module.constants),
                                         caller_module.constants)
            for file, read_line, path, exact in sorted(reads, key=lambda read: (read[2], read[1])):
                # A read of something reached from the document (its edit, an item of it) names no document.
                analysis.reads.append(CorpusRead(where, line, document if exact else None, file, f"{path}:{read_line}"))
            for read_line, path, said in sorted(escapes):
                analysis.refusals.append(Refusal(
                    path, read_line,
                    f"{said}, on the document {where} (line {line}) hands {callee_key[1]}() as {parameter}",
                ))

    for module in held:
        for qualname, function in module.functions.items():
            key = (module.name, qualname)
            where = f"{module.relative}::{qualname}"
            bound = _bindings(function, module.constants)
            for parameter, use in own[key]:
                if parameter is not None:
                    continue
                if use.escape is not None:
                    within = "as the module loads" if qualname == _LOADED else f"in {qualname}()"
                    analysis.refusals.append(Refusal(module.relative, use.line, f"{use.escape} {within}"))
                    continue
                analysis.reads.append(CorpusRead(
                    where, use.line, _subject_document(use.subject, bound, module.constants), use.file,
                    f"{module.relative}:{use.line}",
                ))
            # A parameter no followed call hands a document: what is read through it names no document.
            summary = summaries[key]
            for parameter in sorted(set(summary.reads) | set(summary.escapes)):
                if (key, parameter) in handed:
                    continue
                for file, line, path, _exact in sorted(summary.reads.get(parameter, ()), key=lambda r: (r[2], r[1])):
                    analysis.reads.append(CorpusRead(where, function.lineno, None, file, f"{path}:{line}"))
                for line, path, said in sorted(summary.escapes.get(parameter, ())):
                    analysis.refusals.append(Refusal(
                        path, line, f"{said}, on the document {qualname}() takes as {parameter}",
                    ))
    analysis.reads.sort(key=lambda read: (read.where, read.line, read.read_at))
    analysis.refusals = sorted(set(analysis.refusals), key=lambda refusal: (refusal.where, refusal.line, refusal.said))
    return analysis


def _subject_document(subject: ast.expr, bound: dict[str, str | None], constants: dict[str, str]) -> str | None:
    if isinstance(subject, ast.Name):
        return bound.get(subject.id)
    return _named_document(subject, constants)


def refusal_said(refusal: Refusal) -> str:
    """A refusal as a person reads it: where, what the source does, why the check cannot hold it, and what to
    write instead."""
    return (
        f"{refusal.where} (line {refusal.line}) {refusal.said}. The check holds a file read beside a corpus"
        " document only where the read is spelled out, so it cannot tell whether the document holds what this"
        f" reaches, and a run without the readers would not show it. {_HOW_TO_READ}"
    )


def held_modules(proof_dir: Path = PROOF_DIR) -> list[Path]:
    """The modules the readers' tests are written in: each module of ``READER_PACKAGES`` (tests, helpers and
    ``conftest.py``), and ``proof/conftest.py``, under which every one of them stands."""
    found = {proof_dir / "conftest.py"} if (proof_dir / "conftest.py").is_file() else set()
    for package in READER_PACKAGES:
        found.update(path for path in (proof_dir / package).rglob("*.py") if "__pycache__" not in path.parts)
    return sorted(found)


def reader_test_modules(proof_dir: Path = PROOF_DIR) -> list[Path]:
    """The test modules of ``READER_PACKAGES``."""
    return sorted(path for package in READER_PACKAGES for path in (proof_dir / package).glob("test_*.py"))
