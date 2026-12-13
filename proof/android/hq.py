"""HQ answering an Android device's network with its own views, over a state the unit serves.

A device the lane reads beside HQ's unit has a network (``proof.android.peer``): every request
commcare-android's own HTTP client makes, whatever address the app named, is answered here the way HQ's own
server answers it, by the view HQ's URLconf names for its path behind HQ's own middleware, over the served
state (``proof.formplayer.hq.HqViews``, the same handler Formplayer's requests reach). So the worker's sign-in
is HQ's own key record view and restore view, a form the device sends is taken whole by HQ's receiver (its
locks, its case processing, what it does once they commit, and the Connect forward behind it where the project
space has one), a search runs HQ's search view down to HQ's own Elasticsearch, and a claim makes the case HQ
makes. A request no view answers is HQ's 404. The host the app named is kept with each request, and never
changes which view answers: the lane's HQ is every server a device reaches.

Each device is a fork of the served state of its own (``DevicePeer`` enters it, ``close`` puts it back), so no
device reads what another left, as no state reads what another left. Its sessions meet HQ as the state stands
once the worker has signed in (``DevicePeer.control``): the device signs in at its fork's base, and each walk
it begins is a fork of that base that the next walk's beginning puts back, so nothing a walk sent HQ is there
for the next, as each run of Formplayer's walk is a fork. A device made again after a walk that changed it
(``base``) signs in again at the base.

Each request runs as a request of the unit keyed by its walk and its place in it, so HQ draws the same ids
for it on every run.

Nova's local archive is made for the project space it is published to: its profile names the server, the
project space and the working app (``ota-restore-url``, ``PostURL``, ``key_server``, ``cc_user_domain``), so a
device on it signs in, syncs and sends each form to the addresses it names, through Android's own requester,
and HQ's views answer them as they answer HQ's release. A control's pre-fix archive names no server (finding
59), so a device on it alone makes its requests to Android's own defaults (``R.string.ota_restore_url``,
``R.string.PostURL``, with the username as typed, no project space named), and HQ's views answer them as they
answer anything else. A second device on the same archive
(``delivered``) is given the input the lane gives Core over that archive: every request it makes carries the
worker's own credentials, by the full username HQ made (an archive that names no server names no project space
to qualify the username as typed), its restore is what HQ's own restore view answers the worker, asked at the
project space's restore address, and each form it sends is taken by HQ's receiver under the app's id, as the
released build's profile addresses it. Every other request goes where the app addressed it, so a search runs
at the address the archive names (finding 32's). Only the transport differs, which is what finding 59 names:
the request the app wrote is kept as it wrote it, the device reads HQ's answer as its own, and nothing of
either is changed.
"""

from __future__ import annotations

from contextlib import ExitStack
from dataclasses import asdict, dataclass, field

from proof.lane import progress

# What the device's own messages ask (Peer.java).
RUN = "run"
BASE = "base"
# The device asks how many of its requests HQ has answered so far (``DevicePeer.exchanges``' length), to place a
# step of its own among them (Peer.sent).
SENT = "sent"


@dataclass
class Exchange:
    """One request the device made and how HQ answered it; ``delivered`` the address it was delivered to, where
    it was not the one the app named."""

    walk: str
    method: str
    url: str
    url_name: str | None
    status: int
    raised: str | None = None
    delivered: str | None = None
    # What HQ said where it did not answer 2xx (the start of its body).
    said: str | None = None
    # Whether the device had stopped waiting before HQ's answer reached it (its client's read timeout,
    # ``proof.android.peer.DEVICE_READ_SECONDS``): the answer is HQ's, and the device never read it.
    unread: bool = False

    def record(self) -> dict:
        """The exchange as a record keeps it: ``unread`` only where the device never read the answer, so every
        exchange the device read is written as it always was."""
        found = asdict(self)
        if not found.pop("unread"):
            return found
        return {**found, "unread": True}


def is_restore(request) -> bool:
    """Whether a device's request is its data pull's case fetch (``CommcareRequestGenerator.makeCaseFetchRequest``:
    a GET naming the device and asking for items), wherever the app addressed it."""
    from urllib.parse import parse_qs

    asked = parse_qs(request.query, keep_blank_values=True)
    return request.method == "GET" and asked.get("items") == ["true"] and "device_id" in asked


def is_submission(request) -> bool:
    """Whether a device's request sends a form (a multipart POST holding the form's instance), wherever the app
    addressed it."""
    from proof.formplayer.client import HqRequest
    from proof.formplayer.hq import multipart_parts

    if request.method != "POST" or "multipart/" not in (request.header("Content-Type") or ""):
        return False
    parts = multipart_parts(HqRequest(request.method, request.path, request.query, request.headers, request.body))
    return any(name == "xml_submission_file" for name, _ in parts)


@dataclass
class DevicePeer:
    """HQ, as one device of a served state reaches it (``proof.formplayer.hq.Served``)."""

    served: object
    label: str
    # Whether the device's restore and forms are delivered to HQ's own addresses for the worker and the app (the
    # module's last paragraph), for a device on an archive that names no server.
    delivered: bool = False
    # The kind of device (``Reader.device``): a phone or a tablet.
    device: str = "phone"
    # Where given, what HQ stored of each form a walk sent it, read before the walk's fork is put back
    # (``_stored``): a witness that holds HQ's own record of a device's submission reads it here.
    stored: list | None = None
    exchanges: list = field(default_factory=list)
    _views: object = None
    _walk: object = None
    _stack: object = None
    _device: object = None
    _bases: int = 0
    _walks: int = 0
    # How many submissions HQ's views held when the walk in hand began.
    _sent_before: int = 0

    def __post_init__(self):
        from proof.formplayer.hq import HqViews

        self._views = HqViews(self.served.unit, self.served.worker.username)
        self._device = ExitStack()
        self._device.enter_context(self.served.unit.fork())
        self._at_base()

    @property
    def views(self):
        """HQ's views as the device met them (each request, each submission, search and claim it kept)."""
        return self._views

    def _at_base(self) -> None:
        from proof.hq import redis as hq_redis

        hq_redis.flush()
        self._walk = None
        self._views.begin(f"android|{self.label}|base#{self._bases}".encode(), None)

    def control(self, what: str, name: str) -> bytes | None:
        """A message of the device's own: ``run`` begins the walk ``name`` in a fork of its own; ``base`` puts
        the last walk's fork back, where the device signs in again; ``sent`` is answered with how many of the
        device's requests HQ has answered so far, the index the next exchange will have in ``exchanges``."""
        if what not in (RUN, BASE, SENT):
            raise ValueError(f"The Android device sent the harness a message it has no name for: {what!r}.")
        if what == SENT:
            return str(len(self.exchanges)).encode()
        self._leave()
        if what == BASE:
            self._bases += 1
            self._at_base()
            return
        from proof.hq import redis as hq_redis

        stack = ExitStack()
        self._walks += 1
        try:
            stack.enter_context(progress.activity(f"walk {self._walks}"))
            stack.enter_context(self.served.unit.fork())
            hq_redis.flush()
            self._views.begin(f"android|{self.label}|walk|{name}".encode(), None)
            self._sent_before = len(self._views.submissions)
            forwarding = getattr(self.served, "forwarding", None)
            if forwarding is not None:
                # What HQ's receiver takes from the device in the walk is forwarded to Connect as the device's.
                label = f"android|{self.label}|{name}".encode()
                forwarding.begin(label, reader="android", views=self._views, name=self._run_name(name))
                stack.callback(forwarding.end, label)
        except BaseException:
            stack.close()
            raise
        self._stack, self._walk = stack, name

    def _run_name(self, walk: str) -> str:
        """A walk's run as Connect's record names it: the walk, with the kind of device where it is not a phone,
        so a phone's walk and a tablet's are two runs, each paired with the same device's walk of another
        state."""
        return walk if self.device == "phone" else f"{walk}@{self.device}"

    def _leave(self) -> None:
        stack, self._stack = self._stack, None
        if stack is not None:
            with stack:
                if self.stored is not None:
                    self.stored.extend(self._stored(self._views.submissions[self._sent_before :]))

    def _stored(self, submissions) -> list[dict]:
        """What HQ's receiver stored of each form the walk sent (its log reports are not forms): the form as HQ
        keeps it (``XFormInstance``), and each case its case blocks name with its live links and the forms HQ
        applied to it (``CaseTransaction``), or what HQ raised looking either up."""
        from corehq.form_processor.models import CaseTransaction, CommCareCase, XFormInstance
        from lxml import etree

        from proof.formplayer.hq import DEVICE_REPORT, live_indices

        domain = self.served.domain
        found = []
        for submission in submissions:
            if DEVICE_REPORT in submission.instance:
                continue
            sent = etree.fromstring(submission.instance)
            instance_id = sent.findtext("{*}meta/{*}instanceID")
            record = {"instanceID": instance_id}
            try:
                form = XFormInstance.objects.get_form(instance_id, domain)
                xml = form.get_xml()
                record["form"] = {
                    "normal": form.is_normal,
                    "xmlns": form.xmlns,
                    "xml": xml.decode() if isinstance(xml, bytes) else xml,
                }
                cases = {}
                for block in sent.iter("{http://commcarehq.org/case/transaction/v2}case"):
                    case_id = block.get("case_id")
                    case = CommCareCase.objects.get_case(case_id, domain)
                    cases[case_id] = {
                        "name": case.name,
                        "type": case.type,
                        "external_id": case.external_id,
                        "closed": case.closed,
                        "properties": case.case_json,
                        "indices": live_indices(case),
                        "forms": [t.form_id for t in CaseTransaction.objects.get_transactions(case_id)],
                    }
                record["cases"] = cases
            except Exception as raised:  # noqa: BLE001 - what HQ raised is the record
                record["raised"] = f"{type(raised).__name__}: {raised}"
            found.append(record)
        return found

    def http(self, request):
        """HQ's answer to one request of the device's (``proof.android.peer.DeviceRequest``)."""
        from proof.formplayer.client import HqRequest

        path, headers, delivered = request.path, request.headers, None
        if self.delivered:
            headers = self._credentials(request.headers)
            if is_restore(request) or is_submission(request):
                path = delivered = self._delivery(request)
        answer = self._views(HqRequest(request.method, path, request.query, headers, request.body))
        asked = self._views.exchanges[-1]
        self.exchanges.append(
            Exchange(
                walk=self._walk or f"base#{self._bases}",
                method=request.method,
                url=request.url,
                url_name=asked.url_name,
                status=answer.status,
                raised=asked.raised,
                delivered=delivered,
                said=asked.refusal[:300] if asked.refusal else None,
            )
        )
        return answer.status, answer.headers, answer.body

    def unread(self, request) -> None:
        """The device stopped waiting before HQ's answer to ``request`` reached it. Its exchange is the last one,
        since the proxy answers one request at a time in the order they came, and is marked as an answer the
        device never read."""
        exchange = self.exchanges[-1] if self.exchanges else None
        if exchange is None or exchange.method != request.method or exchange.url != request.url:
            raise ValueError(
                f"The Android device stopped waiting for {request.method[:16]} {request.path[:256]}, but the last"
                " answer HQ gave it was for another request, so there is no exchange to mark as unread. Look at"
                " proof/android/peer.py::Proxy._answer_ready, which answers one request at a time."
            )
        exchange.unread = True

    def _delivery(self, request) -> str:
        """Where HQ takes the device's restore or form for the worker and the app: the project space's restore
        view (``ota_restore``), or the receiver the released build's profile addresses (its ``PostURL``)."""
        import io
        import zipfile

        from django.urls import reverse

        from proof.connect import hq as connect_hq

        served = self.served
        if is_restore(request):
            return reverse("ota_restore", args=[served.domain])
        with zipfile.ZipFile(io.BytesIO(served.archive())) as archive:
            profile = archive.read("profile.ccpr") if "profile.ccpr" in archive.namelist() else None
        return connect_hq.post_path(profile, served.domain)

    def _credentials(self, headers) -> tuple:
        """The request's headers with the worker HQ made as its credentials, by their full username, in place
        of any the app wrote (which name the username as typed, with no project space to qualify it)."""
        import base64

        from proof.android import observe

        served = self.served
        worker = observe.worker(served)
        credentials = base64.b64encode(f"{served.worker.username}:{worker['password']}".encode()).decode()
        kept = tuple((name, value) for name, value in headers if name.lower() != "authorization")
        return (*kept, ("Authorization", f"Basic {credentials}"))

    def close(self) -> None:
        self._leave()
        device, self._device = self._device, None
        if device is not None:
            device.close()
        from proof.hq import redis as hq_redis

        hq_redis.flush()
        forwarding = getattr(self.served, "forwarding", None)
        if forwarding is not None:
            # The ids HQ's restores gave the device are HQ's and the app's, never the device's own.
            forwarding.restores.extend(self._views.restores)
