"""A blank cell alone cannot account for a Formplayer change on first publish."""

from dataclasses import replace
from types import SimpleNamespace

import pytest

from proof.checks import changes, served
from proof.checks.lookup_session_formplayer import lookup_sites
from proof.observe.record import ConfigurationRecords, DocumentRecords

DETAIL = "/menu/4/case_details/short"
COLUMN = DETAIL + "/columns/2"
EXTRAS = DETAIL + "/lookup_extras"
FIELD = """
<field><header width="0"><text/></header><template width="0"><text>
  <xpath function="$calculated_property"><variable name="calculated_property">
    <xpath function="substr(instance('commcaresession')/session/context/userid, 0, 0)"/>
  </variable></xpath>
</text></template></field>"""
SUITE = """
<suite>
  <detail id="m4_case_short">
    <lookup><extra key="worker" value="instance('commcaresession')/session/context/username"/></lookup>
    <field><header><text/></header><template><text/></template></field>
    <field><header width="50"><text/></header><template><text/></template></field>
    {}
  </detail>
  <entry><command id="m4-f0"/>{}<session><datum id="case_id" detail-select="m4_case_short"/></session></entry>
  <menu id="m4"><command id="m4-f0"/></menu>
</suite>"""
SESSION = '<instance id="commcaresession" src="jr://instance/session"/>'


def _trace(added):
    # The second header has an explicit width equal to the original default. It must stay at 50.
    style = dict(displayFormat=None, fontSize=0, horizontalAlign=None, showBorder=False,
                 showShading=False, verticalAlign=None, widthHint=-1)
    commands = dict(type="commands", selections=[], commands=[dict(index=0, displayText="Visits")])
    listing = dict(
        type="entities", menuTitle="Visits", selections=["0"], usesCaseTiles=False, sortIndices=[0],
        headers=["Name", "Region"] + ([""] if added else []),
        endpointActions=[None] * (3 if added else 2),
        styles=[style, style] + ([dict(style, widthHint=0)] if added else []),
        widthHints=[33, 50, 0] if added else [50, 50],
        entities=[
            dict(id=key, data=[name, "East"] + ([""] if added else []), altText=[None] * (3 if added else 2))
            for key, name in (("a/b", "Anne"), ("a~b", "Ben"))
        ],
    )
    return {"runs": [{"steps": [
        {"request": {"selections": []}, "response": commands},
        {"request": {"selections": ["0"]}, "response": listing},
    ]}]}


@pytest.fixture
def witness():
    root = dict(screen="menu", root="root", chosen="m4", choices=[dict(command="m4", text="Visits")])
    detail = dict(screen="case-list", datum="case_id", detail="m4_case_short")
    core = {"runs": [{"trace": [root, detail]}]}
    before, after = _trace(False), _trace(True)
    records = DocumentRecords("sample", "corpus")
    baseline = {"trace": records.blobs.put_json(before)}
    previous = {"trace": records.blobs.put_json(core)}
    files = {"suite.xml": SUITE.format(FIELD, SESSION)}
    observed = SimpleNamespace(
        a=SimpleNamespace(build=SimpleNamespace(files={"suite.xml": SUITE.format("", "")})),
        b_aligned=SimpleNamespace(files=files),
    )
    state = {}

    def differences(artifact="formplayer@B"):
        return served.formplayer_differences(before, after, check="proof3", document="sample", artifact=artifact)

    def sites(rows=None, places=(COLUMN, EXTRAS)):
        state["formplayer"] = {"trace": records.blobs.put_json(after)}
        current = {"trace": records.blobs.put_json(core)}
        records.configurations["test"] = ConfigurationRecords(
            "test", {}, a={"hooks": {"served": {"served": True, "A": {"formplayer": baseline}}}},
            b_aligned={
                "served": {"B": state, "local": state},
                "sessions": {"baseline": previous, "b": current, "local": current},
            },
        )
        document = SimpleNamespace(
            id="sample", hq_authored=True, first_publish_places=((changes.LOOKUP_SESSION_COLUMN, places),),
        )
        return lookup_sites(document, records, "test", differences() if rows is None else rows,
                            observed=observed, local_files=files)

    return SimpleNamespace(sites=sites, differences=differences, files=files, state=state, detail=detail,
                           response=after["runs"][0]["steps"][1]["response"])


def test_only_the_exact_disclosed_list_column_owns_the_rendered_changes(witness):
    rows = witness.differences() + witness.differences("formplayer@local.ccz")
    owner = ("menu", "4", "case_details", "short", "columns", "2")
    assert rows and witness.sites(rows) == {(d.artifact, d.at): owner for d in rows}
    assert witness.sites(witness.differences("formplayer@A")) == {}
    assert witness.sites(places=(COLUMN,)) == {}
    for other in ("/menu/0/case_details/short/columns/2", DETAIL + "/columns/1"):
        assert witness.sites(places=(other, EXTRAS)) == {}
    # A reported value or address must agree with the actual observed response.
    assert witness.sites([replace(rows[0], after="other"), *witness.differences()[1:]]) == {}
    assert witness.sites(witness.differences()[1:]) == {}


@pytest.mark.parametrize("change", [
    lambda r: r["entities"].reverse(),
    lambda r: r["entities"][1].update(id="a/b"),
    lambda r: r["entities"][1].update(id="other"),
    lambda r: r["entities"][0].update(data=["Anne", "West", ""]),
    lambda r: r["entities"][0].update(data=["Anne", "East", "worker"]),
    lambda r: r["entities"][0].update(altText=[None, None, "text"]),
    lambda r: r.update(endpointActions=[None, None, {}]),
    lambda r: r.update(headers=["Name", "", "Region"]),
    lambda r: r.update(sortIndices=[0, 2]),
    lambda r: r["styles"][2].update(widthHint=False),
    lambda r: r.update(widthHints=[34, 50, 0]),
    lambda r: r.update(widthHints=[33, 33, 0]),
    lambda r: r.update(widthHints=[33, 50, 1]),
    lambda r: r.update(selections=["4"]),
])
def test_no_other_change_can_ride_with_the_new_field(witness, change):
    change(witness.response)
    assert witness.sites() == {}


def test_the_selected_detail_and_installed_field_are_required_on_both_sides(witness):
    witness.detail["detail"] = "m3_case_short"
    assert witness.sites() == {}
    witness.detail["detail"] = "m4_case_short"
    witness.files["suite.xml"] = SUITE.format(FIELD.replace("userid", "username"), SESSION)
    assert witness.sites() == {}
    witness.files["suite.xml"] = SUITE.format(FIELD, "")
    assert witness.sites() == {}
    witness.files["suite.xml"] = SUITE.format(FIELD, SESSION).replace('detail-select="m4', 'detail-select="m5')
    assert witness.sites() == {}
    witness.files["suite.xml"] = SUITE.format(FIELD, SESSION)
    witness.state["releaseDiffers"] = {"differing": ["suite.xml"]}
    assert witness.sites() == {}
