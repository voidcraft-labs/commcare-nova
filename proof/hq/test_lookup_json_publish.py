"""Every request Nova's publish sends for a lookup table that travels as JSON, answered again by HQ's own resources.

Contract: ``lib/deployment/__tests__/publishSequence.postgres.test.ts`` ("keeps every request of a JSON table's
lifecycle") publishes a table tagged ``types`` through the production publish (``publishAppToHq``: preflight, the
per-request admission ``store.ts::admitLookupJsonWrite``, the journal and ledger in Postgres, and the executor
``lib/deployment/lookupJsonExecutor.ts`` over Nova's own HTTP client) to a peer that answers as HQ's lookup
resources do, and keeps every request, every answer the peer gave, and each edit a person makes in HQ between two
requests (``fixtures/lookup-json-publish.json``). The lifecycle is: a first publish that makes the table and its
rows; a publish of the same table that writes nothing; an append, a change, a reorder and a removal, each its own
publish; a row create whose answer is lost, which the table waits on until a person removes the row it made in HQ
and its hold passes, and which is then sent once more; a change whose request never reached HQ, sent once after
its hold; a change whose answer is lost, read and never sent again; and a person's edit of a row in HQ between two
of Nova's requests, after which the request that would write over it is never sent.

This test sends the same requests, in the same order, with Nova's API key, to HQ's ``LookupTableResource``,
``v0_6.LookupTableItemResource``, ``LookupTableItemResource`` and ``FixtureResource``
(``operations.api_request``), makes each person's edit with HQ's own models where the case made it, and holds
every answer Nova's publish read to HQ's: its status, and each field of its body the peer answered (HQ's tastypie
pages carry more metadata than Nova reads; a field the peer answers that HQ does not is a difference). HQ mints
its own ids, so each id the peer minted is read as the one HQ minted for the same request: a table's by its tag in
the next list, a row's from its create's answer. A request whose answer never reached Nova is sent and its answer
not compared (the publish never read it); one that never reached HQ is not sent. At the end HQ holds the table
the peer holds, row for row, rank for rank.

The plausible failures: the peer answering a status, a rank or a value HQ would not (a PUT's status, a create's
rank, a value HQ trims), so that Nova's executor decided over answers HQ never gives; a request whose effect in HQ
differs from the peer's model; and HQ ending in another table than the one Nova's ledger then holds.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration

# The lookup resources answer only a project space whose plan grants API access (`HqBaseResource`).
CONFIGURATION = Configuration(privileges={"LOOKUP_TABLES", "API_ACCESS"})
RECORDED = json.loads(
    (Path(__file__).parent / "fixtures" / "lookup-json-publish.json").read_text(encoding="utf-8")
)
REMOTE_ID = re.compile(r"[0-9a-f]{32}")


class Ids:
    """The id HQ minted for each id the peer minted, read off the answers to the same requests."""

    def __init__(self):
        self.hq = {}

    def learn(self, peer_id, hq_id):
        known = self.hq.get(peer_id)
        assert known in (None, hq_id), f"The peer's id {peer_id} stands for {known} and {hq_id} in HQ."
        self.hq[peer_id] = hq_id

    def to_hq(self, value):
        """``value`` with every id the peer minted written as HQ's."""
        if isinstance(value, str):
            return REMOTE_ID.sub(lambda match: self.hq.get(match.group(0), match.group(0)), value)
        if isinstance(value, list):
            return [self.to_hq(item) for item in value]
        if isinstance(value, dict):
            return {key: self.to_hq(item) for key, item in value.items()}
        return value


def _held(peer, hq, where):
    """Each field the peer answered, as HQ answers it: the peer's answer is HQ's, field for field, where it
    answers one at all."""
    if isinstance(peer, dict):
        assert isinstance(hq, dict), f"{where}: the peer answered an object, HQ {json.dumps(hq)}"
        for key, value in peer.items():
            assert key in hq, f"{where}: the peer answered {key}, which HQ does not ({sorted(hq)})"
            _held(value, hq[key], f"{where}/{key}")
    elif isinstance(peer, list):
        assert isinstance(hq, list) and len(hq) == len(peer), (
            f"{where}: the peer answered {json.dumps(peer)}, HQ {json.dumps(hq)}"
        )
        for index, (one, other) in enumerate(zip(peer, hq, strict=True)):
            _held(one, other, f"{where}/{index}")
    else:
        assert peer == hq, f"{where}: the peer answered {json.dumps(peer)}, HQ {json.dumps(hq)}"


def _learn(ids, exchange, answer):
    """The ids HQ minted for the request, read off its answer beside the peer's."""
    path = exchange["path"]
    peer = exchange["answer"]
    if answer is None or peer is None:
        return
    if path.endswith("/lookup_table_item/v2/") and exchange["method"] == "POST":
        ids.learn(peer["id"], answer["id"])
    if "/lookup_table/v1/" in path and exchange["method"] == "GET" and "objects" in peer:
        held = {table["tag"]: table["id"] for table in answer["objects"]}
        for table in peer["objects"]:
            if table["tag"] in held:
                ids.learn(table["id"], held[table["tag"]])


def _edit(state, ids, exchange):
    """A person's edit of one row in HQ, made with HQ's own model as its table page saves one."""
    from corehq.apps.fixtures.models import Field, LookupTableRow

    row = LookupTableRow.objects.get(domain=state.domain, id=ids.to_hq(exchange["rowId"]))
    if exchange["kind"] == "delete-row":
        row.delete()
        return
    row.fields = {
        name: [Field(value=value["field_value"], properties=value["properties"]) for value in values]
        for name, values in exchange["fields"].items()
    }
    row.save()


def test_hq_answers_every_request_of_novas_json_publish_as_the_peer_did(hq):
    from corehq.apps.fixtures.models import LookupTableRow

    from proof.hq import redis as hq_redis
    from proof.hq.seams import api_rate_limits

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        publisher = operations.seed_api_user(state, "lookup-json-publish@example.org", edit_data=True)
        ids = Ids()
        compared = 0
        for index, exchange in enumerate(RECORDED["exchanges"]):
            if exchange["kind"] != "request":
                _edit(state, ids, exchange)
                continue
            if exchange.get("lost") == "request":
                continue
            path = ids.to_hq(exchange["path"]).replace(f"/a/{RECORDED['domain']}/", f"/a/{state.domain}/", 1)
            body = exchange["body"]
            answer = operations.api_request(
                state,
                exchange["method"],
                path,
                credential=publisher,
                body=b"" if body is None else json.dumps(ids.to_hq(body)).encode("utf-8"),
            )
            parsed = json.loads(answer.body) if answer.body else None
            _learn(ids, exchange, parsed)
            if exchange.get("lost") == "answer":
                continue
            where = f"exchange {index} ({exchange['method']} {exchange['path']})"
            assert answer.status == exchange["status"], f"{where}: the peer answered {exchange['status']}, HQ {answer.retained()}"
            if exchange["answer"] is not None:
                _held(ids.to_hq(exchange["answer"]), parsed, where)
            compared += 1
        assert compared > 100, "The recorded publish compared too few answers to hold the peer to HQ."

        # HQ ends holding the table the peer holds: the same rows, at the same ranks, with the same values.
        held = [
            {
                "id": row.id.hex,
                "sortKey": row.sort_key,
                "fields": {
                    name: [{"field_value": value.value, "properties": dict(value.properties)} for value in values]
                    for name, values in row.fields.items()
                },
                "itemAttributes": dict(row.item_attributes),
            }
            for row in LookupTableRow.objects.filter(
                domain=state.domain, table_id=ids.to_hq(RECORDED["table"])
            ).order_by("sort_key", "id")
        ]
        assert held == ids.to_hq(RECORDED["final"])


def test_lookup_table_create_does_not_acknowledge_a_client_selected_identity(hq):
    import pytest

    from django.db import IntegrityError, transaction
    from corehq.apps.fixtures.models import LookupTable
    from proof.hq import redis as hq_redis
    from proof.hq.seams import api_rate_limits

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        publisher = operations.seed_api_user(state, "lookup-identity-editor@example.org", edit_data=True)
        path = f"/a/{state.domain}/api/lookup_table/v1/"
        supplied = "8bfdf2a1867a41eabf5e51125b86372e"

        def post(tag, identity=None):
            data = json.dumps({
                **({"id": identity} if identity else {}),
                "tag": tag, "is_global": True,
                "fields": [{"field_name": "code", "properties": []}],
            }).encode()
            return operations._api_response(state, "POST", path, credential=publisher, body=data)

        with state.operation("create lookup table with its proposed identity", supplied.encode()):
            with pytest.raises(AttributeError, match="'str' object has no attribute 'hex'"):
                post("supplied-identity", supplied)
            assert LookupTable.objects.get(domain=state.domain, tag="supplied-identity").id.hex == supplied
        with state.operation("reject a lookup table ID collision", supplied.encode()):
            try:
                with transaction.atomic():
                    collision = post("unrelated-table", supplied)
                    assert collision.status_code >= 400
            except IntegrityError:
                pass
            assert LookupTable.objects.get(domain=state.domain, id=supplied).tag == "supplied-identity"
            assert not LookupTable.objects.filter(domain=state.domain, tag="unrelated-table").exists()

        with state.operation("inspect the native acknowledgement of a normal create", b"normal identity"):
            answer = post("native-identity")
            assert answer.status_code == 201
            saved = LookupTable.objects.get(domain=state.domain, tag="native-identity")
            assert saved.id.hex != supplied
            assert saved.id.hex not in answer.headers.get("Location", "")
            assert saved.id.hex.encode() not in answer.content


def test_a_new_lookup_table_can_hold_an_exact_creation_witness_until_rows_are_written(hq):
    """A vacant tag alone cannot identify the POST's result after a concurrent replacement."""
    from corehq.apps.fixtures import fixturegenerators
    from corehq.apps.fixtures.models import LookupTable
    from proof.hq import redis as hq_redis
    from proof.hq.seams import api_rate_limits

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        publisher = operations.seed_api_user(
            state, "lookup-witness-editor@example.org", edit_data=True, mobile_access=True,
        )
        tag = "creation-witness"
        marker = "nova_create_622630ce82d8468885cfee2095b2baf9"
        root = f"/a/{state.domain}/api/lookup_table/v1/"

        def send(method, path, attributes):
            return operations.api_request(state, method, path, credential=publisher, body=json.dumps({
                "tag": tag, "is_global": True, "fields": [{"field_name": "code", "properties": []}],
                "item_attributes": attributes,
            }).encode())

        with state.operation("hold the new rowless table by a unique declaration", b"creation witness"):
            assert send("POST", root, [marker]).status == 201
            held = LookupTable.objects.get(domain=state.domain, tag=tag)
            path = root + held.id.hex + "/"
            detail = operations.api_request(state, "GET", path, credential=publisher)
            assert detail.status == 200 and json.loads(detail.body)["item_attributes"] == [marker]
            xml = fixturegenerators.ItemListsProvider()._get_fixture_element(held, "example-worker", [])
            assert len(xml.find(f"./{tag}_list")) == 0

        with state.operation("remove only the witness on the exact table", b"strip creation witness"):
            assert send("PUT", path, []).status in (200, 204)
            observed = operations.api_request(state, "GET", path, credential=publisher)
            assert observed.status == 200
            assert json.loads(observed.body)["id"] == held.id.hex
            assert json.loads(observed.body)["item_attributes"] == []

        with state.operation("recreate the same tag without the proof", b"foreign reconstruction"):
            removed = operations.api_request(state, "DELETE", path, credential=publisher)
            assert removed.status in (202, 204)
            assert send("POST", root, []).status == 201
            replacement = LookupTable.objects.get(domain=state.domain, tag=tag)
            assert replacement.id != held.id
            assert replacement.item_attributes == []


def test_hq_keeps_a_compatible_same_tag_definition_change(hq):
    from datetime import timedelta
    from xml.etree import ElementTree
    import pytest
    from corehq.apps.fixtures.fixturegenerators import ItemListsProvider
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow
    from corehq.apps.fixtures.exceptions import FixtureTypeCheckError
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.determinism import EPOCH, clock_at
    from proof.hq.seams import api_rate_limits

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        publisher = operations.seed_api_user(state, "lookup-schema-editor@example.org", edit_data=True, mobile_access=True)
        root = f"/a/{state.domain}/api"

        requests = 0

        def send(method, path, body=None):
            nonlocal requests
            requests += 1
            payload = b"" if body is None else json.dumps(body).encode("utf-8")
            with state.operation(f"lookup-json-{method}-{requests}", payload):
                return operations.api_request(
                    state, method, f"{root}/{path}", credential=publisher,
                    body=payload,
                )

        def synchronize(minute, *, since=None, force=False):
            path = f"/a/{state.domain}/phone/restore/?version=2.0"
            if since is not None:
                path += f"&since={since}"
            if force:
                path += "&overwrite_cache=true"
            with clock_at(EPOCH + timedelta(minutes=minute)):
                with state.operation(f"fixture-shape-sync-{minute}", path.encode()):
                    result = operations.api_request(state, "GET", path, credential=publisher)
            assert result.status == 200, result.retained()
            xml = ElementTree.fromstring(result.body)
            token = xml.findtext("{http://commcarehq.org/sync}Sync/{http://commcarehq.org/sync}restore_id")
            assert token
            fixture = xml.find("./{*}fixture[@id='item-list:villages']")
            if fixture is None:
                return token, None
            [row] = fixture.findall("./{*}villages_list/{*}villages")
            return token, (row.findtext("{*}code"), row.get("district"))

        def device(cached=None):
            table = LookupTable.objects.get(id=table_id)
            provider = ItemListsProvider()
            if cached is None:
                nodes = provider._get_global_items(table, state.domain)
            else:
                [payload] = provider.get_global_items(state.domain, [table], "worker", overwrite_cache=not cached)
                nodes = ElementTree.fromstring(b"<fixtures>" + payload + b"</fixtures>")
            fixture = next(node for node in nodes if node.get("id") == "item-list:villages")
            [row] = fixture.findall("./villages_list/villages")
            return {
                "fields": {child.tag: child.text for child in row},
                "attributes": row.attrib,
                "indexed": [field.name for field in table.fields if field.is_indexed],
            }

        original = {
            "tag": "villages", "is_global": True,
            "fields": [{"field_name": "name", "properties": []}],
            "item_attributes": [],
        }
        index_definition = {**original, "fields": [{**original["fields"][0], "is_indexed": True}]}
        refused_index_create = send("POST", "lookup_table/v1/", index_definition)
        assert refused_index_create.status == 400 and "is_indexed" in refused_index_create.body
        assert send("POST", "lookup_table/v1/", original).status == 201
        table_id = LookupTable.objects.get(domain=state.domain, tag="villages").id.hex
        initial = {
            "data_type_id": table_id, "item_attributes": {},
            "fields": {"name": {"field_list": [{"field_value": "North", "properties": {}}]}},
        }
        made = send("POST", "lookup_table_item/v2/", initial)
        assert made.status == 201, made.retained()
        row_id = json.loads(made.body)["id"]
        definition_path = f"lookup_table/v1/{table_id}/"
        row_path = f"lookup_table_item/v1/{row_id}/"
        refused_index_update = send("PUT", definition_path, index_definition)
        assert refused_index_update.status == 400 and "is_indexed" in refused_index_update.body
        before = device()
        assert before == {"fields": {"name": "North"}, "attributes": {}, "indexed": []}

        added = {
            **original,
            "fields": [*original["fields"], {"field_name": "code", "properties": []}],
            "item_attributes": ["district"],
        }
        early = send("PUT", definition_path, added)
        assert early.status in (200, 202, 204), early.retained()
        try:
            device()
        except FixtureTypeCheckError:
            invalid_intermediate = True
        else:
            invalid_intermediate = False
        assert invalid_intermediate
        assert send("PUT", definition_path, original).status in (200, 202, 204)
        staged = {
            **initial,
            "item_attributes": {"district": "north"},
            "fields": {**initial["fields"], "code": {"field_list": [{"field_value": "N", "properties": {}}]}},
        }
        assert send("PUT", row_path, staged).status in (200, 202, 204)
        assert device(cached=True) == before, "The old app must still receive its old fixture before the definition is extended."
        original_token, original_projection = synchronize(1)
        assert original_projection == (None, None)
        with clock_at(EPOCH + timedelta(minutes=2)):
            definition_reply = send("PUT", definition_path, added)
            assert definition_reply.status in (200, 204), definition_reply.retained()
        def written_between(earliest, latest):
            modified = LookupTable.objects.get(id=table_id).last_modified
            return ((EPOCH + timedelta(minutes=earliest)).replace(tzinfo=None)
                    <= modified < (EPOCH + timedelta(minutes=latest)).replace(tzinfo=None))

        assert written_between(2, 3)
        assert device(cached=True) == before, "The JSON definition PUT must not be mistaken for a cache refresh."
        stale_token, stale_projection = synchronize(3, since=original_token)
        assert stale_projection == (None, None)
        _, refreshed_projection = synchronize(4, force=True)
        assert refreshed_projection == ("N", "north")
        later_token, omitted_after_refresh = synchronize(5, since=stale_token)
        assert omitted_after_refresh is None
        with clock_at(EPOCH + timedelta(minutes=6)):
            activation_reply = send("PUT", definition_path, added)
            assert activation_reply.status in (200, 204), activation_reply.retained()
        assert written_between(6, 7)
        activated_token, activated_projection = synchronize(7, since=later_token)
        assert activated_projection == refreshed_projection
        together = device(cached=False)
        assert device(cached=True) == together, "A verified native refresh serves the new shape to later devices."
        assert together == {"fields": {"name": "North", "code": "N"}, "attributes": {"district": "north"}, "indexed": []}

        # Removing the stored value before the declaration fails a fresh
        # restore for everyone. Retire the declaration while keeping the
        # occurrence data and the row identity, then remove the stored key.
        assert send("PUT", row_path, initial).status in (200, 202, 204)
        with pytest.raises(FixtureTypeCheckError):
            device()
        assert send("PUT", row_path, staged).status in (200, 202, 204)
        retired = {**added, "item_attributes": []}
        with clock_at(EPOCH + timedelta(minutes=8)):
            assert send("PUT", definition_path, retired).status in (200, 202, 204)
        assert device() == {**together, "attributes": {}}
        old_detail = json.loads(send("GET", row_path).body)
        assert old_detail["item_attributes"] == {"district": "north"}
        with clock_at(EPOCH + timedelta(minutes=9)):
            assert send("PUT", row_path, {**staged, "item_attributes": {}}).status in (200, 202, 204)
        _, retired_projection = synchronize(10, force=True)
        assert retired_projection == ("N", None)
        with clock_at(EPOCH + timedelta(minutes=11)):
            assert send("PUT", definition_path, retired).status in (200, 202, 204)
        _, retired_delta = synchronize(12, since=activated_token)
        assert retired_delta == retired_projection
        assert send("PUT", definition_path, original).status in (200, 202, 204)
        assert device() == before
        assert send("PUT", row_path, initial).status in (200, 202, 204)
        assert device() == before
        assert LookupTableRow.objects.get(id=row_id).table_id.hex == table_id
        renamed = send("PUT", definition_path, {**original, "tag": "different"})
        assert renamed.status == 400
        empty_occurrences = {**initial, "fields": {"name": {"field_list": []}}}
        assert send("PUT", row_path, empty_occurrences).status in (200, 202, 204)
        assert device() == {"fields": {}, "attributes": {}, "indexed": []}
        selected_count = send(
            "GET", f"fixture/v1/?fixture_type_id={table_id}&offset=9007199254740991&limit=1",
        )
        assert selected_count.status == 200, selected_count.retained()
        counted = json.loads(selected_count.body)
        assert counted["meta"]["total_count"] == 1 and counted["objects"] == []
        assert counted["meta"]["offset"] == 9007199254740991 and counted["meta"]["next"] is None
        detail = send("GET", row_path)
        assert json.loads(detail.body)["fields"]["name"]["field_list"] == []
        assert send("PUT", row_path, initial).status in (200, 202, 204)
        write_evidence("same-tag-json-schema-change", {
            "before": before,
            "jsonIndexSettingRefused": [refused_index_create.status, refused_index_update.status],
            "countOfRowsWithEmptyOccurrences": counted["meta"]["total_count"],
            "definitionBeforeBackfillBreaksRestore": invalid_intermediate,
            "bothReaders": together,
            "definitionAndActivationStatuses": [definition_reply.status, activation_reply.status],
            "incrementalSyncAcrossDefinitionChange": [
                original_projection, stale_projection, refreshed_projection,
                omitted_after_refresh, activated_projection,
            ],
            "afterRemovingTheNewDeclarationThenItsData": device(),
            "retiredAttributeFullAndIncremental": [retired_projection, retired_delta],
            "stableTable": table_id, "stableRow": row_id,
        })
