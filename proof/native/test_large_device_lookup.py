"""Load the last streamed fixture row with the pinned Core installer and XPath engine.

Contract: Nova's local archive carries a lookup table whose streamed rows put
the suite past 16 MiB, and Core installs it whole and reads its last row, as
a device does. The archive is the ``large-device-lookup`` family's product
(``proof/native/producers/emit-large-device-lookup.ts``), which the corpus
carries as ``native/``, so a lane shard reads it without Nova's
``node_modules``. The plausible failures: an archive Core refuses to install,
and a fixture whose later rows the installer drops.
"""

from zipfile import ZipFile

from proof.core.artifacts import form_xmlns
from proof.core.test_evaluate import restore64
from proof.observe.sessions import admitted

FAMILIES = ("large-device-lookup",)


def test_core_installs_a_lookup_beyond_the_former_nova_aggregate_limits(native, core_runner):
    archive = native.family("large-device-lookup") / "large-device-lookup.ccz"
    with ZipFile(archive) as zipped:
        assert zipped.getinfo("suite.xml").file_size > 16 * 1024 * 1024
        name, = [name for name in zipped.namelist() if name.endswith("/forms-0.xml")]
        xmlns = form_xmlns(zipped.read(name))

    rows = "instance('regions')/regions_list/regions"
    expressions = [
        f"count({rows})",
        f"count({rows}/*)",
        f"string({rows}[value = 'r10001']/label)",
        f"string({rows}[value = 'r10001']/extra7)",
    ]
    with admitted(core_runner, archive) as installed:
        assert installed["admitted"], installed["problems"]
        worker = core_runner.evaluate(
            app=installed["app"], xmlns=xmlns, restoreBase64=restore64(),
            expressions=expressions,
            answers=[{"path": "/data/region", "value": "1"}],
        )
    assert [value.get("value") for value in worker["values"]] == [
        "10001", "110011", "Last region", "available",
    ], worker["values"]
    [question] = worker["answers"]
    assert question["result"] == "ok" and question["choices"] == [
        {"text": "Last region", "value": "r10001"},
    ], question
