"""Load the last streamed fixture row with the pinned Core installer and XPath engine."""

from pathlib import Path
from zipfile import ZipFile

from proof.core.artifacts import form_xmlns
from proof.core.test_evaluate import restore64
from proof.observe.sessions import admitted
from proof.processes import run


def test_core_installs_a_lookup_beyond_the_former_nova_aggregate_limits(core_runner, tmp_path):
    archive = tmp_path / "large-device-lookup.ccz"
    log = tmp_path / "large-device-lookup.log"
    root = Path(__file__).resolve().parents[2]
    with log.open("wb") as output:
        result = run(
            ["node", "--conditions=react-server", "--import", "tsx",
             "proof/native/producers/emit-large-device-lookup.ts", str(archive)],
            timeout=120, cwd=root, stdout=output, stderr=output,
        )
    assert result == 0, log.read_text()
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
        {"label": "Last region", "value": "r10001"},
    ], question
