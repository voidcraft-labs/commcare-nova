# Address receivers in HQ’s Search editor

The native Search editor keeps a geocoder receiver on a plain text field or a fixture
choice field. Its Save action drops the receiver on a date, date range, checkbox,
barcode, or address field. The widget and its other settings survive. The same rule
applies whether the subscription names an address field present on the screen or an
unused topic.

The native witness starts with a saved Search field and a seeded receiver expression.
It opens the case-list editor, saves, and checks the saved widget and receiver expression.
It then opens Web Apps, chooses an address using the controlled geocoder response, and
observes the resulting screen. The same save also retains ordinary text subscriptions
elsewhere in the suite.

- HQ pin `d6c6e16d8ae12a5d0680fe6cce5c51a8b4c8708b`. The editor hides the
  receiver input for these widgets, and the server's Search property serializer only
  writes the receiver for plain text and fixture choices.
  [Editor control](https://github.com/dimagi/commcare-hq/blob/d6c6e16d8ae12a5d0680fe6cce5c51a8b4c8708b/corehq/apps/app_manager/templates/app_manager/partials/modules/bootstrap3/case_search_property.html#L163-L172)
  [Save rule](https://github.com/dimagi/commcare-hq/blob/d6c6e16d8ae12a5d0680fe6cce5c51a8b4c8708b/corehq/apps/app_manager/views/modules.py#L1148-L1169)
- Ten native HQ editor and Web Apps journeys exercised both topic states for each
  of the five widgets.
  [Hosted native proof](https://github.com/voidcraft-labs/commcare-nova/actions/runs/47122671780)
