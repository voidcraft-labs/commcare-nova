# Whole-app answers

Nova needs facts about other forms even to edit one question. For example,
a question can read a case selected on an earlier screen, and the same form
can open from different menus. A reusable answer must describe what the
current app would do on every such route.

## What can be shared

The Builder, the validator and the writer use the same settled document.
A draft stays inside a reduction. The store accepts the actual value the
gate checked. Undo, redo and a matching save acknowledgement can reuse
work already done for that value. A different peer edit can still preserve
the records it left unchanged.

The table in `lib/domain/answers.ts` owns derived results. Choose the smallest
input that covers every fact the calculation reads.

- A form slice contains its own records and field tree. A narrow field edit
  can leave every other form's slice intact. Inserting or deleting a key can
  require examining every slice to establish what stayed the same.
- An answer that depends on other forms also needs the relevant context.
  For example, the types of calculated values and the case data available
  on entry can change without any change to the local field tree.
- Link analysis builds the route graph and propagates case types along its
  components. If those types affect the available index names, the solver
  checks the dependent facts again under the new assumptions. A route graph
  can survive a rename when the available routes and Otherwise decisions
  are unchanged.
- Validation can reuse a form's results only when its dependencies agree.
  App rules still see the whole app. An authoritative save checks the stored
  base and the proposed document separately.

See [the answer table](../../lib/domain/CLAUDE.md#the-table-of-answers)
for key construction, settlement and invalidation.

A single plain Text or Number question can use the same validation scope
as a field edit. The Builder follows incoming links and checks for changes
in inferred types, carried cases and settings. If other app state changes
during cleanup or the addition has richer behavior, it uses the full gate.
For an isolated new question or form link, undo records the corresponding
removal directly. If the addition also changed dependent state, undo needs
the full comparison to restore that state.

## Edits and alternatives

A batch checks identity, order and live ownership against its starting
document and the changes in sequence. A private workspace can resume its
unclosed reduction. Its live indexes advance with the next extension.
A rejected attempt cannot advance a retry. Cleanup remains provisional
until the batch commits. In particular, a temporarily missing question
hint must not erase the translation needed when that hint returns.

Some answers require an intermediate state. A translation must match the
source wording at the point where it is supplied. An implicit selection can
depend on the links available at that step. For a case property rename the
whole edit is one command. These checks use the relevant settled state.

Move checks share the proposed field tree or placement facts where those
facts determine the result. A move that changes inferred values, transfers
writes or puts a write in a different submission can require checking the
specific candidate. The Builder computes case write alternatives when
their menu opens and checks the current edit at commit.

See [the mutation contract](../../lib/doc/CLAUDE.md) and
[private workspaces](../../lib/agent/change-set/CLAUDE.md).

## Evidence

The cost tests count work, so a faster machine cannot hide an extra pass.

| Check | What it establishes |
| --- | --- |
| [Whole-app derivations](../../lib/doc/__tests__/wholeAppDerivationCost.test.ts) | Route and reference index builds at two app sizes, including construction, removal, undo and redo |
| [Form slices](../../lib/doc/__tests__/formSliceCarry.test.ts) | Reused results agree with an independent cold document |
| [Case links](../../lib/domain/__tests__/caseLinkOwners.test.ts) | A cycle shares its graph across presentation edits and rebuilds it for route changes |
| [Moving questions](../../lib/doc/__tests__/formSectionVerdicts.test.ts) | Three and sixteen readers can share one proposed form |
| [Ordered edits](../../lib/doc/__tests__/appliedBatchEquivalence.test.ts) | Split construction batches agree with a fresh preparation and the historical reducer |
| [Case write menus](../../components/builder/case-operations/__tests__/OwnWriteOverflow.test.tsx) | Closed rows avoid hypothetical edits and an open menu follows permission changes |

### Synthetic Builder measurements

The baseline includes the single batch reduction and precedes form slices.
Each sample loaded the same persisted app into a new Builder store, checked
it, warmed the normal reads and started each edit from the same document.
The two apps had 40 questions per form, parent and child cases, form links,
and a second language. The larger one had 24 menus, 240 forms, 9,600
questions, 256 case changes and 8,737 translations.

The larger app was measured at three points. The middle column of results
shows the effect of sharing form answers before the changes to structural
validation, undo and translation cleanup. Each cell is the median of eight
local samples in milliseconds, without per-answer timing probes. Each edit
succeeded and changed the stored document. The measurement covers reduction,
validation and recording history. It excludes rendering, network and
persistence.

| Edit | Baseline | Before structural changes | After structural changes |
| --- | ---: | ---: | ---: |
| Change a label | 400.6 | 291.9 | 281.5 |
| Change a display condition | 393.2 | 273.6 | 271.3 |
| Add a plain Number question | 943.7 | 943.1 | 333.8 |
| Rename a case property | 975.8 | 966.1 | 867.5 |
| Add a form link | 826.9 | 811.4 | 716.6 |

The largest change came from narrowing validation and removing the replay
that used to construct the inverse of a single question addition. A form
link can change what a menu carries, so it still takes the full gate.
Renames can affect many forms and translations. Those timings varied more
across samples. These measurements describe synthetic apps on one machine.

Separate runs counted derivations. For a label change, form structure and
submission layout builds each fell from 240 to one. Expression checks fell
from 7,616 to 4,395. For a plain Number addition, form structure builds
fell from 480 to one and expression checks from 30,008 to 4,395. A property
rename and a link addition still ran 26,408 expression checks each. All
five edits built one reference index and one translation inventory in
the answer table.

The export comparison used 35 native proof producer families on both
versions. Across 1,066 files, the differences were archive packaging in
17 containers and source fingerprints in two manifests. Archive member
names, order, compression, flags, attributes and contents agreed. The
changed hashes matched the source files at each revision.
