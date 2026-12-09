"""Load the last streamed fixture row with the pinned Core installer and XPath engine.

Nova's archive is the ``large-device-lookup`` family
(``proof/native/producers/emit-large-device-lookup.ts``), read from the
products the lane's corpus carries, since a CI shard runs none of Nova's
TypeScript.
"""

from zipfile import ZipFile

from proof.core.artifacts import form_xmlns
from proof.core.test_evaluate import restore64
from proof.native import produce
from proof.observe.sessions import admitted

FAMILY = "large-device-lookup"


def test_core_installs_a_lookup_beyond_the_former_nova_aggregate_limits(core_runner, tmp_path):
    products = tmp_path / FAMILY
    log = tmp_path / f"{FAMILY}.log"
    failure = produce.family_product(FAMILY, products, log)
    output = log.read_text(errors="replace")[-4000:] if log.is_file() else ""
    assert failure is None, f"Nova's large lookup archive {failure}. Its output ({log}) ends:\n{output}"
    archive = products / "large-device-lookup.ccz"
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
