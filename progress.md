# Progress

## 2027-01-01 - #220 cell comments (not started, blocked on spec)

Issue #220 is one sentence: planners need a comment on an editable cell and a corner mark showing a comment exists. Nothing was implemented.

Open questions that need the product owner before building (no business rules were invented):

1. Where does a comment attach: to the cell as seen (row path, measure, period, so an aggregate can carry one) or to the leaf cells under it? What happens when the row or period it sits on is regrouped or converted?
2. Scenario scope: one comment per scenario, or shared across scenarios and copies?
3. Who can read, add, edit and delete comments (planner, admin), one comment or a thread, edit history, and length limit?
4. How does it relate to the override reason and note (#106, D22)? Is it a separate thing or the note shown on the cell?
5. Storage: a new DynamoDB item family needs leading-key grants, a storage protocol section (design/storage-consistency-protocol.md) and a read path for the marks, because the cell query carries only four flag bits.
6. Should comments appear in the history sheet and the worksheet download (#221)?

Next steps: answers to the above, then a spec section (tech spec plus UI spec for the corner mark, which stacks on the cell renderer of PR #279), then build issues.
