"""Two visits with distinguishable values for the Details and persistent context reader journeys."""

from dataclasses import replace

from proof.observe.casedata import CaseDatabase, CaseRecord, USER_ID, USERNAME


def visits():
    moment = "2026-01-01T00:00:00.000000Z"

    def visit(case_id, name, village, previous):
        return CaseRecord(
            case_id=case_id,
            case_type="visit",
            name=name,
            owner_id=USER_ID,
            opened_on=moment,
            modified_on=moment,
            external_id=None,
            properties=(("village", village), ("last_visit", previous), ("rank", name))
            + tuple((f"visit_part_{i}", f"{name} {i}") for i in range(1, 8)),
        )

    return CaseDatabase(USER_ID, USERNAME, (), (visit("west", "Amina", "West", "Monday"),
                                                visit("east", "Baraka", "East", "Tuesday")))


def named_heading_visits():
    """Valid coordinates before the named tile adds its heading."""
    database = visits()
    values = {
        "visit_part_1": "https://example.org/visit",
        "visit_part_5": "1.25 2.75",
        "visit_part_6": "12 24 15 24 15 20",
        "visit_part_7": "12 24 14 22",
    }
    return replace(database, cases=tuple(
        replace(case, properties=tuple((key, values.get(key, value)) for key, value in case.properties))
        for case in database.cases
    ))
