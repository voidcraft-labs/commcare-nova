"""What a worker's device makes of a state the unit serves, as records (``proof/android/README.md``).

Where the unit serves a state to Formplayer and the Web Apps client (``proof.observe.served``), it also hands
it to CommCare Android, read by commcare-android's own code (``proof.android.client``), on a device whose
network HQ's own views answer over that state (``proof.android.hq``). Each request is one device:

- ``app``: the archive a worker installs of the state, the worker HQ made signing in on it (HQ's key record and
  restore views), and every walk down the app's menus with what each screen shows, each form a walk saves sent
  to HQ's receiver, each search sent to HQ's search view and each claim to HQ's claim view;
- ``installs``: two archives installed in turn on one device;
- ``update``: a device on one archive updated to another, with every form left incomplete before it and a
  worker's own settings.

A record keeps the reader's answer and every request the device made of HQ with HQ's answer (``hq``), each a
blob, and each picture the device drew of what a worker sees (``pictures``, the PNGs its answer names by
digest). The archive of a released state is HQ's own download of the released build with the app's multimedia
(``release_archive``: ``hqmedia/views.py::iter_app_files``, what a worker installs from a file with nothing
left to fetch). A request the reader itself could not answer raises, so no record holds it.
"""

from __future__ import annotations

import io
import json
import tempfile
import zipfile
from pathlib import Path

# What every search screen's free-text prompts are also answered with, on a screen of its own: an answer that
# holds both quote marks, which no XPath string literal can hold (finding 48).
QUERY_ANSWER = 'it\'s "x"'
ANSWERS = Path(__file__).resolve().parents[1] / "core" / "answers.json"
# A worker's own settings, written before an update: the two a worker sets on Android's settings screen that
# HQ's profile can force (MainConfigurablePreferences, R.xml.main_preferences; ``profile.settings`` in an
# answer names every recorded setting that screen declares).
WORKER_SETTINGS = {"cc-enable-tts": "yes", "cc-autoup-freq": "freq-daily"}
# A zip entry's timestamp: the earliest the format holds.
EPOCH = (1980, 1, 1, 0, 0, 0)


def _zipped(entries) -> bytes:
    """Entries as the ``.ccz`` file a worker installs, in name order with a fixed timestamp."""
    held = io.BytesIO()
    with zipfile.ZipFile(held, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in sorted(entries):
            archive.writestr(zipfile.ZipInfo(name, EPOCH), content, zipfile.ZIP_DEFLATED)
    return held.getvalue()


def archive_bytes(entries) -> bytes:
    """A device archive's entries (``proof.observe.build.device_archive``) as the file a worker installs."""
    return _zipped(entries)


def release_archive(served, *, profile_key=None) -> bytes:
    """The released build of a served state as HQ's archive download hands it with the app's multimedia
    (``hqmedia/views.py::iter_app_files``, index files and multimedia both)."""
    from corehq.apps.hqmedia.views import iter_app_files

    from proof.hq import operations
    from proof.observe.build import ArrangementRefused, _bytes

    build = operations.held_app(served.unit, served.build_id)
    entries, errors, _ = iter_app_files(build, True, True, build_profile_id=profile_key)
    # HQ's media errors are complete only once its iterator is exhausted (iter_media_files).
    entries = [(name, _bytes(content)) for name, content in entries]
    if errors:
        raise ArrangementRefused(errors)
    return _zipped(entries)


def stored_archive(archive_record, blobs) -> bytes | None:
    """A state's archive as its record keeps it (``proof.observe.build.archive_record``), zipped; None where it
    keeps none."""
    if not archive_record or not archive_record.get("entries"):
        return None
    return _zipped((name, blobs.get(digest)) for name, digest in archive_record["entries"].items())


def released(build) -> bool:
    """Whether HQ makes a release of a state from its recorded build (``proof.observe.runs.unbuildable``, read
    from the record: HQ's validation listed no error and raised nothing, and HQ wrote the build's files); no
    worker is ever handed an archive of a state HQ does not release."""
    if build is None:
        return False
    return (
        build.get("files") is not None and "validate_app" not in (build.get("raised") or {}) and not build.get("errors")
    )


def worker(served) -> dict:
    """The worker HQ made, as they sign in on Android: the name HQ gave them without the project space's, and
    their password."""
    from corehq.apps.users.util import raw_username

    from proof.formplayer.hq import PASSWORD

    return {"username": raw_username(served.worker.username), "password": PASSWORD}


def _answers() -> dict:
    return json.loads(ANSWERS.read_text(encoding="utf-8"))


def _read(
    served,
    blobs,
    label,
    op,
    archives: dict,
    options: dict,
    *,
    delivered: bool = False,
    sent=None,
    submissions=None,
    about=None,
    stored=None,
    search_fixtures=None,
) -> dict:
    from proof.android.hq import DevicePeer
    from proof.formplayer.hq import DEVICE_REPORT
    from proof.lane import progress
    from proof.observe import services

    with tempfile.TemporaryDirectory(prefix="proof-android-") as directory:
        arguments = dict(options)
        for role, content in archives.items():
            path = Path(directory, f"{role}.ccz")
            path.write_bytes(content)
            arguments[role] = str(path)
        if op == "installs":
            arguments = {"archives": [arguments.pop("first"), arguments.pop("second")], **arguments}
        drawn = Path(directory, "drawn")
        drawn.mkdir()
        # The request label may come from a stand-alone reader test. Log only the harness's state vocabulary.
        source = label.split(":", 1)[0]
        state = source if source in ("A", "B", "B-edit", "local", "save", "republish") else "archive"
        device = "tablet" if options.get("device") == "tablet" else "phone"
        delivery = " delivered" if delivered else ""
        stage = f"{state} {op}{delivery} {device}"
        if state in ("B", "save") and op == "app" and not delivered:
            from proof.diagnostics import stages

            report = stages.operation(
                stage, f"android/{device}", lambda: [stages.digest(archives["archive"]), options], count="native"
            )
        else:
            report = progress.activity(stage, count="native")
        with report:
            reader = services.android()
            peer = DevicePeer(
                served, label, delivered=delivered, device=options.get("device", "phone"), stored=stored
            )
            try:
                if search_fixtures is not None:
                    peer.views.capture_search_fixtures = True
                answer = reader.request(op, peer=peer, drawn=drawn, worker=worker(served), **arguments)
            finally:
                peer.close()
                if search_fixtures is not None:
                    search_fixtures.extend(peer.views.searches)
        # Each picture the device drew, as a blob the record names (a record names every blob it reads).
        pictures = sorted(blobs.put(path.read_bytes()) for path in drawn.glob("*.png"))
    if submissions is not None:
        submissions.extend(one for one in peer.views.submissions if DEVICE_REPORT not in one.instance)
    if sent is not None:
        # Each form the device sent HQ's receiver, as it sent it; its log reports are not forms.
        sent.extend(
            submission.instance for submission in peer.views.submissions if DEVICE_REPORT not in submission.instance
        )
    # The ids HQ drew for the app and for the state's release name what every state of the app has one of (a
    # release's own address, which its profile hands the device, and every request the device addresses by it),
    # never what a worker reads, so they are written ``@app`` and ``@build`` as Connect's records write them.
    from proof.formplayer import canonical

    ids = {served.app_id: "@app", served.build_id: "@build"}
    if served.usercase_id:
        # HQ creates this case for the worker, independently of the app's bytes. As in Formplayer's record,
        # name that identity without changing its properties or any reference to another case.
        ids[served.usercase_id] = "@usercase"
    answer = canonical.replace_text({**answer, **(about or {})}, ids)
    asked = canonical.replace_text([entry.record() for entry in peer.exchanges], ids)
    found = {"answer": blobs.put_json(answer), "hq": blobs.put_json(asked)}
    if pictures:
        found["pictures"] = pictures
    return found


# What ``app`` is given for a device whose GPS gives the lane's own fix (``Sensors.java``).
LANE_FIX = "lane"


def app(
    served,
    blobs,
    *,
    installation_languages=None,
    install_diagnostics: bool = False,
    label: str,
    archive: bytes,
    delivered: bool = False,
    fix=LANE_FIX,
    location_granted=False,
    clock=None,
    sent=None,
    submissions=None,
    stored=None,
    device: str = "phone",
    commands=None,
    views: bool = False,
    help_questions: tuple[str, ...] = (),
    type_refused: bool = False,
    keys: bool = False,
    controls: bool = False,
    callouts=None,
    case_lookup_returns=None,
    case_lookup_returns_by_detail=None,
    case_lookup_legacy_mode=None,
    case_lookup_for_every_language: bool = False,
    questions=None,
    repeat_additions=None,
    save_incomplete: str | None = None,
    save_language: str | None = None,
    first_screen_choice: str | None = None,
    reopen: bool = False,
    reopen_restore: bytes | None = None,
    searches=None,
    capture_sort_rows: bool = False,
    search_fixtures=None,
    synchronous_filter_terms: tuple[str, ...] | None = None,
    search_answers=None,
    checkbox_sequence=None,
) -> dict:
    """The ``app`` request on ``archive`` over the served state; with ``delivered``, the device's requests made as
    the worker HQ made and its restore and forms delivered to HQ's own addresses for the worker and the app
    (``proof.android.hq``); ``fix`` where the device's GPS puts it (``[latitude, longitude, altitude,
    accuracy]``, or None for a GPS that finds no fix); ``location_granted`` if the worker gave the app location access
    before opening the list; ``clock`` the device's instant where it is not the lane's; ``sent``, a list each form the
    device sent HQ is added to; ``stored``, a list what HQ's receiver stored of each such form is added to
    (``proof.android.hq.DevicePeer.stored``); ``search_fixtures`` keeps HQ's Search answers even when loading the
    device's list fails; ``device`` a phone or a tablet held in landscape (``Reader.device``).
    Every walk is walked again in each language the served app holds but the one it starts
    in, as every reader's walk is (``proof.observe.walks.chosen``), the same languages for every archive of the
    state so the walks of two archives pair by name.

    A test steers the request with the keys ``Screens.java::read`` reads (``proof/android/README.md``, the
    ``app`` request): ``commands``, the forms walked alone, each from home (``m<menu>-f<form>``); ``views``, each
    screen's views as Android laid them out; ``type_refused``, a value the form refused typed into the
    question's own box; ``keys``, a number keypad question's value entered into its own box one character at a
    time, so the box keeps what its own filters keep; ``controls``, the drawn widgets' input methods, grid widths and
    offered actions; ``questions``, the values for each question the answer table carries, by its reference
    (``Answers.java::valuesFor``); ``repeat_additions``, how many times the worker selects the button to add a repeat;
    ``save_incomplete``, a form whose first screen is answered and saved
    incomplete; ``first_screen_choice``, an exact value to pick on the unfinished form's first single select;
    ``reopen_restore``, the data pull applied after the save and before reopen; ``reopen``, that record reopened
    from home's incomplete forms and completed; and ``searches``,
    terms each list the walk opens is searched for beside the words its rows show (``Lists.java::searched``),
    what each finds held under the list's ``searches`` with fuzzy search as installed, on and off.
    With ``capture_sort_rows``, each Sort by choice records the rows on that same list before the tap too.
    For a filter that crashes Android's background thread, ``synchronous_filter_terms`` asks Core's filter
    directly about the first list's loaded entities on one command. Its matches and exceptions are recorded
    under ``synchronousFilters`` without starting the list's interactive searches.
    ``case_lookup_returns`` exercises the installed Android lookup action and records the list after each
    controlled companion reply. ``case_lookup_returns_by_detail`` sends replies once to each named short
    detail in a native walk. ``case_lookup_legacy_mode`` overrides the reporting-domain preference only during
    the lookup list’s creation, while the test worker keeps its own HQ credentials.
    With ``case_lookup_for_every_language``, each language's walk starts with its own replies.
    ``search_answers`` supplies text or a spinner label by query datum and prompt name. A datum can instead
    name an ordered list of edits, each a map of prompt names to answers. The device then records the
    widgets and answers on opening and after each edit, before pressing Search once. It records the
    result and answer instances its session actually holds after each of those successful searches."""
    from proof.observe import walks

    answers = _answers()
    if checkbox_sequence is not None:
        answers["searchPrompts"] = {**answers["searchPrompts"], "checkboxSequence": checkbox_sequence}
    if repeat_additions is not None:
        answers["repeats"] = {"add": repeat_additions}
    if questions is not None:
        answers["questions"] = {
            reference: [values] if isinstance(values, str) else list(values) for reference, values in questions.items()
        }
    options = {
        "answers": answers,
        "queryAnswer": QUERY_ANSWER,
        "device": device,
        "languages": walks.chosen(served.languages if installation_languages is None else installation_languages),
    }
    if install_diagnostics:
        options["installDiagnostics"] = True
    if fix != LANE_FIX:
        options["position"] = fix
    if location_granted:
        options["locationGranted"] = True
    if clock is not None:
        options["clock"] = clock
    if commands is not None:
        options["commands"] = list(commands)
    if views:
        options["views"] = True
    if help_questions:
        options["helpQuestions"] = list(help_questions)
    if type_refused:
        options["typeRefused"] = True
    if controls:
        options["controls"] = True
    if callouts is not None:
        options["callouts"] = callouts
    if case_lookup_returns is not None:
        options["caseLookupReturns"] = case_lookup_returns
    if case_lookup_returns_by_detail is not None:
        options["caseLookupReturnsByDetail"] = case_lookup_returns_by_detail
    if case_lookup_for_every_language:
        options["caseLookupForEveryLanguage"] = True
    if case_lookup_legacy_mode is not None:
        options["caseLookupLegacyMode"] = case_lookup_legacy_mode
    if keys:
        options["keys"] = True
    if save_incomplete is not None:
        options["saveIncomplete"] = save_incomplete
    if save_language is not None:
        options["saveLanguage"] = save_language
    if first_screen_choice is not None:
        options["firstScreenChoice"] = first_screen_choice
    inputs = {"archive": archive}
    if reopen_restore is not None:
        inputs["reopenRestore"] = reopen_restore
    if reopen:
        options["reopen"] = True
    if search_answers is not None:
        options["searchAnswers"] = search_answers
    if searches is not None:
        options["searches"] = list(searches)
    if capture_sort_rows:
        options["captureSortRows"] = True
    if synchronous_filter_terms is not None:
        if (capture_sort_rows or searches is not None or len(options.get("commands", [])) != 1
                or not synchronous_filter_terms):
            raise ValueError("Synchronous filtering needs one command, filter terms and no interactive sorts or searches.")
        options["synchronousFilterTerms"] = list(synchronous_filter_terms)
    return _read(
        served,
        blobs,
        label,
        "app",
        inputs,
        options,
        delivered=delivered,
        sent=sent,
        submissions=submissions,
        stored=stored,
        search_fixtures=search_fixtures,
    )


def automatic_location(served, blobs, archive, fix, label, *, node="/data/meta/location"):
    """Open the exported form, observe its metadata before a fix, then give Android one device fix."""
    return _read(served, blobs, label, "location", {"archive": archive},
                 {"command": "m0-f0", "node": node, "fixes": [fix]})


def installs(served, blobs, *, label: str, first: bytes, second: bytes) -> dict:
    """``first`` then ``second`` installed on one device."""
    return _read(served, blobs, label, "installs", {"first": first, "second": second}, {})


def required_apps(served, blobs, archive: bytes, installed: list[str], label: str) -> dict:
    """The destination or dialog when the worker presses Start on this phone."""
    return _read(served, blobs, label, "required-apps", {"archive": archive}, {"installed": installed})


def profile_identity(archive: bytes) -> dict:
    """What an archive's profile names the app it is and its version by: its ``uniqueid`` and ``version``."""
    from lxml import etree

    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        profile = zipped.read("profile.ccpr")
    root = etree.fromstring(profile, etree.XMLParser(resolve_entities=False, no_network=True))
    return {"uniqueid": root.get("uniqueid"), "version": root.get("version")}


def update(
    served, blobs, *, label: str, before: bytes, after: bytes, incomplete: bool, delivered: bool = False
) -> dict:
    """A device on ``before`` updated to ``after``, over a worker's own settings, with every form left incomplete
    before it where ``incomplete``; with ``delivered``, its requests made as ``app``'s are with it. The answer
    names each archive's profile ``uniqueid`` and ``version`` (``archives``), since Android's ``UpToDate`` names
    only the app the device holds."""
    options = {"preferences": dict(WORKER_SETTINGS)}
    if incomplete:
        options["incompleteForms"] = True
    archives = {"archives": {"before": profile_identity(before), "after": profile_identity(after)}}
    return _read(
        served,
        blobs,
        label,
        "update",
        {"archive": before, "update": after},
        options,
        delivered=delivered,
        about=archives,
    )
