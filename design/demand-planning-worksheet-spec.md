# Demand Planning Worksheet --- Product Specification

**Document type:** Product and implementation specification\
**Status:** Draft for builder-agent implementation\
**Target application:** React-based web application\
**Primary use case:** Interactive demand-planning worksheet with
independently drillable product and time hierarchies

------------------------------------------------------------------------

## 1. Product overview

Build a spreadsheet-like demand-planning worksheet for viewing, editing,
and analyzing planning measures across a product hierarchy and a time
hierarchy.

The central interface is a two-axis hierarchical planning matrix:

-   **Rows:** Product hierarchy, with planning measures displayed
    beneath each currently visible product member.
-   **Columns:** Time hierarchy, independently expandable from Year to
    Quarter to Month to Week.
-   **Cells:** Measure values at the intersection of a product member
    and a time period.
-   **Aggregation:** Values are aggregated to the currently displayed
    product and time levels using measure-specific aggregation rules.

The worksheet must support both global drill-down and selective
drill-down. Users must be able to expand every product node to a deeper
level, expand only selected nodes, and show different branches at
different hierarchy levels at the same time.

This is not a conventional flat data grid and should not be implemented
as a simple tree table. It is an OLAP-style planning worksheet with
independently controlled row and column hierarchies.

## 2. Goals

1.  Let planners inspect demand measures at different levels of product
    detail.
2.  Let planners independently inspect time at different levels of
    detail.
3.  Support mixed product aggregation levels in one worksheet.
4.  Support a large product assortment: approximately 1,000--50,000
    product combinations.
5.  Provide a responsive, spreadsheet-like interaction model.
6.  Keep hierarchy, aggregation, and planning logic independent of the
    selected grid-rendering library.
7.  Allow future extension to additional dimensions, measures,
    calendars, scenarios, and planning workflows.

## 3. Non-goals for the initial implementation

Unless explicitly added to a later phase, do not build these as part of
the first release:

-   A full Excel replacement (formula language, arbitrary cell formulas,
    macros).
-   A general-purpose BI dashboard or charting suite.
-   Arbitrary user-defined cube modeling.
-   Multi-user real-time collaborative cell editing.
-   Automated forecast generation or statistical forecasting algorithms.
-   Complex parent-to-child allocation when users edit an aggregated
    parent value. The data model should leave room for this, but the
    allocation policy must be specified separately before enabling
    parent-level edits.
-   Unlimited drag-and-drop pivot configuration.

The tech spec (§1.1) later brought user-defined models and parent-level
editing into the first release. The rest of this list, and other features
the specs put off, are assigned to release 2 or 3 in §17.

## 4. Core terminology

  -----------------------------------------------------------------------
  Term                                Definition
  ----------------------------------- -----------------------------------
  Product dimension                   The classification used to
                                      organize products: one main item
                                      and its attributes (§5.1).

  Main item                           The dimension's primary key, such
                                      as Product Name. Each main item
                                      is unique in its dimension.

  Attribute                           A property of the main item, such
                                      as Category, Family or Type, with
                                      exactly one value per main item.

  Attribute value                     One entry of an attribute's list,
                                      such as Laptops, with a code and
                                      a description.

  Row hierarchy                       The worksheet's chosen attributes,
                                      in order, nested below one All
                                      row (§5.1.1).

  Selected row level                  The row attribute used as the
                                      initial or global display depth.

  Local expansion                     Expanding one particular row
                                      without expanding every row at
                                      that level.

  Mixed-level view                    A view in which some rows are
                                      displayed collapsed while others
                                      are expanded to the next
                                      attribute.

  Time dimension                      The calendar hierarchy used to
                                      organize planning periods.

  Time period                         A year, quarter, month, or week.

  Measure                             A planning metric such as
                                      Unconstrained Forecast, P50
                                      Forecast, Consensus Forecast, or
                                      Actual Orders.

  Cell value                          The value of one measure for one
                                      row and one time period.

  Roll-up                             Aggregating main-item values to a
                                      row's group, or child periods to a
                                      parent time period.

  Row projection                      The ordered list of visible rows
                                      and their measure rows after
                                      applying expansion state.

  Column projection                   The ordered list of visible time
                                      periods after applying time
                                      expansion state.
  -----------------------------------------------------------------------

## 5. Functional requirements

### 5.1 Dimensions, attributes and row grouping

*Revised 2026-12-30 (#225). The tech spec decisions D27–D31 hold the full
rules.*

A dimension is **not a tree**. It has one **main item**, its primary key
(for example Product Name, or Server Type), and any number of
**attributes** of the main item (for example Category, Family, Type,
Vendor). A representative product dimension:

  Main item      Category      Family      Type       Vendor
  -------------- ------------- ----------- ---------- -----------------
  Product A      Electronics   Computers   Laptops    Altos Computing
  Product B      Electronics   Computers   Laptops    Beta Systems
  Product C      Electronics   Computers   Desktops   Altos Computing

The labels and the number of attributes are configurable. Do not
hard-code the example attributes.

- Each main item has a stable code, a name, and **exactly one value per
  attribute**. A blank value is stored and shown as `-`.
- Each attribute is **its own list of values**, each with a code that
  never changes and an editable description. "Altos Computing" is one
  value, shared by every product it supplies.
- If a main item can have several values of something (several
  vendors), that thing is a dimension of its own in the cube.
- A dimension has no attribute order. Attribute values have no
  attributes of their own for now.
- Time is different: it keeps its fixed tree, Year → Quarter → Month →
  Week (§5.3).

#### 5.1.1 Row hierarchy

A worksheet's rows are an ordered list of **up to 10 row attributes**,
chosen from any of its cubes' dimensions (an attribute or the main item
itself), in **any order**. One **All** row sits at the top, and each row
attribute is its own nested level below it. Rows show only the value
combinations that exist in the cube's valid combinations.

Example, rows Type › Vendor › Product Name:

-   All
    -   Laptops
        -   Altos Computing
            -   Product A
        -   Beta Systems
            -   Product B
    -   Desktops
        -   Altos Computing
            -   Product C

The order is free: Vendor › Type is as valid as Type › Vendor, and a
worksheet may mix attributes of several dimensions in any order, such
as Family › Region › Vendor. Any row's values are the total over every
main item that matches the values on its path, so the order never
changes a total. A dimension with no row attribute is totalled over all
of it.

#### 5.1.2 Global and selective drill-down

Users choose the **row depth**: which row attribute rows are shown down
to. Rows at that attribute are collapsed and show their measures.
Changing the depth clears rows expanded or collapsed by hand.

Users can also expand or collapse an individual row. Expanding Altos
Computing under Laptops does not expand it under Desktops. The
worksheet supports rows at different depths simultaneously.

#### 5.1.3 Expand/collapse controls

Provide: - Expand all. - Collapse all. - Expand one row. - Collapse one
row. - The row depth control. - Clear visual indication of the
attribute of each displayed row.

Expand/collapse actions must preserve a predictable row order.

### 5.2 Measures as rows

Measures are displayed as rows beneath each deepest visible row: every
collapsed row, and every row of the last row attribute. A collapsed
row's measures are aggregated over all of it, with no extra All row in
between. Measures are not displayed as columns.

Example measures: - Unconstrained Forecast - P50 Forecast - Consensus
Forecast - Actual Orders

For each visible product member, show its configured measures as child
rows.

Important behavior: - If Laptops is the visible product member, show one
set of measures aggregated across all products under Laptops. - If
Product Name is the visible level, show a separate set of measures for
Product A, Product B, and other visible product names. - In a
mixed-level view, show measures for each visible node at that node's own
aggregation level. - Do not show duplicate measure rows for hidden
descendants. - Measures should have a consistent configured order.

The visual hierarchy should distinguish group rows from measure
rows. For example:

``` text
Electronics
  Computers
    Laptops
      Unconstrained Forecast
      P50 Forecast
      Consensus Forecast
      Actual Orders
    Desktops
      Unconstrained Forecast
      P50 Forecast
      Consensus Forecast
      Actual Orders
```

When Laptops is expanded to Product Name, its measure rows are replaced
by product-name members and their measure rows:

``` text
Electronics
  Computers
    Laptops
      Product A
        Unconstrained Forecast
        P50 Forecast
        Consensus Forecast
        Actual Orders
      Product B
        Unconstrained Forecast
        P50 Forecast
        Consensus Forecast
        Actual Orders
```

A product member's measure rows should be visually grouped under that
member. Whether measure groups themselves are collapsible is a UX
option; the initial default should be that measures are visible.

### 5.3 Time hierarchy

The time hierarchy is independently expandable and collapsible.

Required levels: 1. Year 2. Quarter 3. Month 4. Week

Example: - 2026 - Q1 - January - Week 1 - Week 2 - ... - February - Q2 -
Q3 - Q4

Users must be able to: - Display annual columns. - Expand a year into
quarters. - Expand selected quarters into months. - Expand selected
months into weeks. - Expand all or collapse all time nodes. - Mix time
levels in one view, such as some months expanded to weeks while other
months remain at month level.

The time hierarchy must be independent of product hierarchy state.
Changing product expansion must not reset time expansion, and vice
versa.

#### 5.3.1 Weekly planning horizon

The worksheet must support at least one year of weekly buckets. The
design should not assume that all years contain exactly 52 weeks;
calendar definitions may contain 52 or 53 weeks.

#### 5.3.2 Calendar mapping

Use an explicit calendar-period mapping. Each week must map to its
parent month, quarter, and year according to the selected planning
calendar.

Do not infer period membership solely from display labels.

The calendar configuration must define: - Calendar type (for example,
Gregorian or fiscal). - Period identifiers. - Period start and end
dates. - Parent-child relationships. - Week numbering convention. - How
weeks spanning two months or quarters are assigned.

For the initial implementation, use a deterministic assignment rule in
the calendar configuration. Do not silently split a week's value across
two months. If split-week allocation is required later, it must be an
explicit calendar/aggregation policy.

### 5.4 Matrix layout

The primary worksheet is a matrix:

-   Left frozen area: product hierarchy and measure labels.
-   Main body: time-period columns.
-   Cells: values for the relevant measure and product/time
    intersection.

The product hierarchy occupies rows. Measures are nested beneath visible
product members. The time hierarchy occupies columns.

The layout must support: - Frozen product/measure columns while
horizontally scrolling through time. - Horizontal scrolling for large
time horizons. - Vertical scrolling for large product assortments. -
Clear row and column hierarchy indentation. - Distinct styling for
product rows and measure rows. - Distinct styling for expanded and
collapsed time headers. - Numeric alignment and consistent formatting. -
Optional subtotal/aggregate styling for parent-level product and time
intersections.

Avoid rendering every product-period-measure cell in the DOM. Use
virtualization.

### 5.5 Aggregation and roll-up

Aggregation must be performed by an application-level
planning/aggregation layer, not delegated to the grid component.

The system must aggregate values along both dimensions: - Product
roll-up: aggregate descendant product values to a visible parent product
member. - Time roll-up: aggregate descendant periods to a visible parent
time period. - Cross-dimensional roll-up: aggregate across both product
descendants and time descendants for each displayed cell.

Aggregation must be measure-specific.

Examples: - Unit forecasts and actual order quantities commonly use
`sum`. - Percentages, rates, and ratios must not automatically use
`sum`. - Averages may require weighted averages. - Some measures may
require custom aggregation logic.

Each measure must define an aggregation strategy, such as: - `sum` -
`average` - `weightedAverage` - `min` - `max` - `last` - `custom`

The aggregation engine must avoid double-counting. A displayed parent
value should be derived from its appropriate descendant base values, not
by summing overlapping parent and child records.

Where a measure is not additive across a dimension, the measure
definition must specify the correct behavior. Do not assume every
measure can be summed across product or time.

The engine must also define behavior for: - Missing values. - Null
values. - Zero values. - Incomplete periods. - Partial product
hierarchies. - Late-arriving actuals. - Closed versus open planning
periods.

### 5.6 Editing behavior

The first implementation should clearly distinguish editable and
read-only measures.

Each measure must define: - Whether it is editable. An editable
measure is editable at every grouping it is defined over (tech spec
D28). - Validation rules. - Numeric precision and formatting. -
Whether edits are saved immediately or staged.

**Important unresolved business rule:** Editing a parent-level
aggregated value (for example, the Laptops forecast) requires a policy
for distributing that value to child products. Do not implement
arbitrary or equal allocation by default. Until a policy is defined,
parent-level aggregate cells should be read-only, or edits should be
disabled with a clear explanation.

For leaf-level edits, update the corresponding base planning value and
refresh all affected roll-ups.

#### 5.6.1 Overrides, reasons and holds (added 2026-12-12)

Planners adjust a system forecast rather than replace it:

-   A **baseline** measure (for example Statistical Forecast) is read-only
    and loaded by import. An **override** measure (for example Consensus
    Forecast) shows the planner's value where one was entered and the
    baseline everywhere else.
-   Overridden cells are marked, and the marker reveals the baseline
    value, the change, who made it, when, and why.
-   Clearing an override restores the baseline.
-   Large changes need a **reason code** from a list the admins maintain,
    with an optional note.
-   Planners can **hold** cells so that edits made at a parent level
    spread around them instead of changing them.
-   Every override, clear and hold is kept in the edit history.

Tech spec decisions D21–D23 and `design/ui-design-spec.md` §5 define the
behaviour and the UI.

### 5.7 Scenarios and versions

The data model should allow a scenario/version dimension even if the
first release exposes only one scenario.

An administrator can delete a scenario that is neither the default scenario nor
the baseline scenario. Deleting is permanent; archiving hides a scenario and
keeps its values.

Examples: - Baseline - Working Forecast - Approved Plan

Do not bake scenario identity into product or period identifiers.

### 5.8 Filtering and sorting

Recommended initial capabilities: - Filter rows by name or by
attribute values. - Filter to selected categories/families/types. -
Search for a value and reveal every row where it appears. - Sort
sibling rows by configured order or name. - Preserve the row hierarchy
when sorting.

Filtering must not cause misleading parent aggregates. Define whether a
parent value reflects all descendants or only filtered descendants.
Prefer showing that the view is filtered and keeping the aggregate
semantics explicit.

## 6. Interaction and UX requirements

### 6.1 Hierarchy controls

Product and time hierarchy controls must be independent.

A product expand/collapse action must not change time columns. A time
expand/collapse action must not change product rows.

The UI should provide clear affordances: - Chevron or equivalent for
expandable nodes. - Indentation for hierarchy depth. - Separate visual
treatment for group rows and measure rows. - Tooltips or labels where
the hierarchy level is not obvious.

### 6.2 Keyboard and spreadsheet interaction

Plan for: - Arrow-key navigation between cells. - Enter/F2 to edit
eligible cells. - Escape to cancel an edit. - Tab/Shift+Tab
navigation. - Copy/paste for rectangular ranges, if supported by the
chosen grid. - Focus indication. - Accessible labels for expand/collapse
controls.

Keyboard behavior must not conflict with hierarchy expansion. For
example, left/right arrow behavior should be context-sensitive and
documented.

### 6.3 Cell formatting

Support configurable formatting by measure: - Integer or decimal. -
Decimal precision. - Thousands separators. - Optional unit
suffix/prefix. - Negative-value display. - Null/missing display. -
Conditional formatting as a future extension.

Do not infer units from measure names.

### 6.4 Loading, errors, and empty states

Provide: - Loading state for initial worksheet data. - Loading state for
expanding large nodes or retrieving periods. - Error state with retry. -
Empty state when filters return no product members. - Clear indication
when a value is unavailable versus zero.

## 7. Data model

The implementation should separate hierarchy definitions, measure
definitions, calendar definitions, base planning values, and UI state.

A possible TypeScript model follows. Adapt names and storage
representation as appropriate, but preserve the separation of concerns.

### 7.1 Product hierarchy

``` ts
interface MainItem {
  id: string;
  code: string;          // never changes
  name: string;
  sortOrder: number;
  values: Record<string /*attributeId*/, string /*valueId*/>;  // one per attribute
}
```

Store main items as columns, with one value-index column per
attribute, rather than as a nested object. The tech spec §4.2–4.3 has
the full model.

### 7.2 Attributes and values

``` ts
interface Attribute {
  id: string;
  code: string;          // never changes
  name: string;
}

interface AttributeValue {
  id: string;
  attributeId: string;
  code: string;          // never changes; '-' is the blank value
  description: string;   // editable
  sortOrder: number;
}
```

### 7.3 Measure definitions

``` ts
type AggregationType =
  | "sum"
  | "average"
  | "weightedAverage"
  | "min"
  | "max"
  | "last"
  | "custom";

interface MeasureDefinition {
  id: string;
  name: string;
  displayOrder: number;
  aggregation: AggregationType;
  editable: boolean;     // at every grouping
  numberFormat?: {
    decimals?: number;
    prefix?: string;
    suffix?: string;
  };
  aggregationConfig?: Record<string, unknown>;
}
```

Custom aggregation must be implemented through registered, testable
aggregation functions. Avoid evaluating arbitrary code or formulas from
data records.

### 7.4 Calendar and periods

``` ts
type PeriodLevel = "year" | "quarter" | "month" | "week";

interface PlanningPeriod {
  id: string;
  parentId?: string;
  level: PeriodLevel;
  label: string;
  startDate: string;
  endDate: string;
  sortOrder: number;
  fiscalYear?: string;
  fiscalQuarter?: string;
}
```

### 7.5 Planning values

``` ts
interface PlanningValue {
  productId: string;  // Base product member, normally leaf-level
  measureId: string;
  periodId: string;   // Base planning period, normally week-level
  scenarioId?: string;
  value: number | null;
  updatedAt?: string;
  updatedBy?: string;
}
```

Prefer storing base-grain values (for example, leaf product × week ×
measure × scenario) and calculating parent roll-ups. If the backend
stores pre-aggregated values for performance, the source-of-truth and
invalidation rules must be explicit.

### 7.6 Worksheet view state

``` ts
interface WorksheetViewState {
  rowOverrides: Map<string /*path*/, "expanded" | "collapsed">;
  timeExpandedNodeIds: Set<string>;
  rowGlobalDepth?: number;   // 0 (All) … number of row attributes
  timeGlobalDepth?: number;
  productSearch?: string;
  filters?: Record<string, unknown>;
  scenarioId?: string;
}
```

Expansion state should be independent for product and time. It may be
persisted per user and worksheet if that is a product requirement.

### 7.7 Row projection

The row projection is a derived view, not the source of truth.

``` ts
type PathStep = { attributeId: string; valueId: string };

type WorksheetRow =
  | {
      kind: "group";
      key: string;
      path: PathStep[];      // [] is the All row
      level: number;         // 0 for All, k for the k-th row attribute
      attributeId?: string;
      valueId?: string;
      hasChildren: boolean;
      expanded: boolean;
    }
  | {
      kind: "measure";
      key: string;
      path: PathStep[];
      measureId: string;
    };
```

Generate measure rows beneath each collapsed row and each row of the
last row attribute. The row projection should contain only visible rows
and their measure rows. A row is identified by its path of attribute
values, never by a tree node.

### 7.8 Column projection

``` ts
interface WorksheetColumn {
  kind: "period";
  key: string;
  periodId: string;
  level: PeriodLevel;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}
```

Generate visible period columns from the time hierarchy and time
expansion state.

## 8. Technical architecture

Use clear separation between the following layers.

### 8.1 Data access layer

Responsibilities: - Fetch product hierarchy metadata. - Fetch measure
definitions. - Fetch calendar/period hierarchy. - Fetch planning values
for the requested worksheet scope. - Persist permitted edits. - Handle
pagination or range-based retrieval where appropriate.

Avoid coupling UI components directly to backend response shapes. Map
API responses into stable domain models.

### 8.2 Hierarchy engine

Responsibilities: - Maintain or consume product tree metadata. - Apply
global depth and per-node expansion state. - Generate visible product
members. - Generate visible time periods. - Support expand/collapse
operations. - Preserve stable ordering and stable row/column keys.

The engine should be pure or mostly pure so it can be unit-tested
independently of React.

### 8.3 Aggregation engine

Responsibilities: - Resolve the base descendants represented by a
visible product member. - Resolve the base periods represented by a
visible time period. - Apply the measure's aggregation strategy. -
Return values for each visible product × measure × visible period
intersection. - Cache results where beneficial. - Invalidate affected
aggregates when base values change.

Do not implement aggregation inside cell renderers.

### 8.4 Worksheet state/controller

Responsibilities: - Coordinate product and time expansion state. -
Coordinate filters, scenario selection, and active worksheet. - Request
data as the visible range changes. - Handle cell edit lifecycle. -
Expose a stable view model to the grid.

### 8.5 Grid renderer

Responsibilities: - Render virtualized rows and columns. - Render
product and measure row types differently. - Render hierarchical time
headers. - Render cells and editing controls. - Support frozen columns
and scrolling. - Forward interactions to the worksheet controller.

The grid must not own business rules for hierarchy or aggregation.

## 9. Grid library evaluation

The grid library is a rendering and interaction layer. It must be
evaluated against the actual two-axis hierarchy requirement, not only
ordinary row virtualization.

Candidates previously identified (superseded on 2026-12-12: the tech spec
§11 now evaluates AG Grid and a TanStack Table + TanStack Virtual grid styled
with shadcn/ui; the notes below are kept for the record):

### 9.1 Glide Data Grid

Potential fit: - Open-source MIT foundation. - Canvas-based rendering
and strong performance characteristics. - Flexible custom cell
rendering.

Trade-offs: - Product hierarchy projection must be implemented by the
application. - Hierarchical time headers must be implemented by the
application. - Application must implement aggregation and
expand/collapse behavior. - Verify current feature set, licensing,
accessibility, and clipboard/editing requirements before committing.

Best fit when fully open-source and customization are priorities.

### 9.2 RevoGrid / RevoGrid Pro

Potential fit: - Spreadsheet-oriented grid with more built-in
functionality. - Worth prototyping for hierarchical rows and
grouped/hierarchical columns.

Trade-offs: - Verify that the exact required row-tree and grouped-column
behavior is available in the chosen edition. - Confirm current
commercial licensing and feature restrictions. - Do not assume a feature
is included in the open-source core merely because it appears in product
documentation.

Best fit if its supported features materially reduce implementation
effort and the licensing is acceptable.

### 9.3 React Data Grid (Comcast)

Potential fit: - Open-source MIT project. - Virtualized grid and row
tree capabilities.

Trade-offs: - Previously identified limitation around simultaneously
supporting the required grouped/hierarchical columns. - Would likely
require substantial custom header and projection work.

### 9.4 Selection process

Build a focused proof of concept before selecting the library. The proof
of concept must demonstrate: 1. Product hierarchy with 4 levels. 2.
Selective expansion producing mixed levels. 3. Measures beneath each
visible product member. 4. Time hierarchy with Year → Quarter → Month →
Week. 5. Selective expansion of time columns. 6. Simultaneous product
and time hierarchy expansion. 7. Frozen product/measure columns. 8.
Virtualization with representative data volume. 9. Cell selection,
keyboard navigation, and an editable leaf-level cell. 10. Correct
aggregate values at parent product and parent time levels.

Do not select a library based only on a demo of a conventional flat
grid.

## 10. Performance and scalability

Target assortment: approximately 1,000--50,000 product combinations.

Performance requirements: - Use row virtualization. - Use column
virtualization where supported or necessary. - Avoid creating React
elements for all product × measure × period combinations. - Keep row and
column projections lightweight. - Use stable keys to minimize
rerendering. - Memoize derived hierarchy projections where
appropriate. - Cache aggregate values by product member, measure,
period, and scenario. - Invalidate only affected aggregates after
edits. - Avoid repeated descendant scans for every cell. - Use indexed
descendant/ancestor relationships or precomputed roll-up structures
where profiling shows a need. - Fetch data in ranges or scopes rather
than requiring the entire cube in the browser.

The implementation should be benchmarked using realistic combinations
of: - 50,000 leaf products. - Multiple measures (at least four). - 52/53
weekly periods per year. - Multiple years where practical. - Expanded
and collapsed hierarchy states. - Filters and search.

Do not assume the browser should hold every possible product × measure ×
period value at once. Determine an appropriate server/client split after
measuring payload size and interaction latency.

## 11. API and backend considerations

Exact endpoints are not prescribed, but the API should support the
following logical operations:

-   Retrieve hierarchy metadata.
-   Retrieve measure definitions.
-   Retrieve calendar hierarchy and period metadata.
-   Retrieve planning values for a product scope, measure set, period
    scope, and scenario.
-   Retrieve aggregated values for requested product members and
    periods, if aggregation is performed server-side.
-   Save an eligible base-grain cell edit.
-   Retrieve updated values or aggregate deltas after a save.

Example conceptual query:

``` ts
interface WorksheetQuery {
  worksheetId: string;
  scenarioId?: string;
  productMemberIds: string[];
  measureIds: string[];
  periodIds: string[];
}
```

For large worksheets, consider APIs that accept hierarchy scopes or
visible member IDs rather than huge lists of leaf IDs.

The backend and frontend must agree on: - Aggregation semantics. -
Calendar membership. - Null handling. - Numeric precision. - Edit
permissions. - Scenario/version semantics.

Avoid calculating one aggregation in the backend and a subtly different
aggregation in the frontend.

## 12. Accessibility

Provide: - Keyboard-accessible expand/collapse controls. - Meaningful
accessible names for product and period headers. - Visible focus
state. - Sufficient contrast for hierarchy and selection indicators. -
Screen-reader-friendly labels for measure rows and editable cells where
supported by the grid. - Non-color-only indication of selection,
editability, and validation errors.

Canvas-based grids may have accessibility limitations. Evaluate these
explicitly during the proof of concept.

## 13. Testing strategy

### 13.1 Unit tests

Test: - Product hierarchy projection at each depth. - Selective
expansion and collapse. - Mixed-level row projection. - Measure-row
generation. - Time hierarchy projection. - Mixed-level column
projection. - Parent product aggregation. - Parent time aggregation. -
Cross-dimensional aggregation. - Each measure aggregation strategy. -
Null and missing-value behavior. - Calendar week-to-month/quarter/year
assignment. - Cache invalidation after a base value edit.

### 13.2 Integration tests

Test: - Loading hierarchy and worksheet data. - Expanding a product
node. - Expanding a time node. - Expanding product and time
simultaneously. - Editing a permitted leaf-level cell. - Refreshing
parent aggregates after an edit. - Filtering and searching. - Error and
retry behavior.

### 13.3 End-to-end acceptance scenarios

**Scenario A --- Product roll-up** 1. Open the worksheet at Product Type
level. 2. Confirm Laptops displays one row group of measures. 3. Confirm
values represent all products under Laptops. 4. Expand Laptops to
Product Name. 5. Confirm Product A and Product B appear with separate
measure rows. 6. Confirm their values reconcile to the Laptops aggregate
according to the measure's aggregation rule.

**Scenario B --- Mixed product levels** 1. Expand Laptops to Product
Name. 2. Leave Desktops collapsed at Product Type. 3. Confirm Product A
and Product B are displayed individually. 4. Confirm Desktops remains
represented by its aggregated measures. 5. Confirm unrelated product
branches retain their current expansion state.

**Scenario C --- Time roll-up** 1. Open the worksheet with Year columns.
2. Expand one year to quarters. 3. Expand one quarter to months. 4.
Expand one month to weeks. 5. Confirm other quarters/months remain at
their current levels. 6. Confirm the displayed values reconcile to the
parent period using the measure aggregation rule.

**Scenario D --- Independent axes** 1. Expand one product branch. 2.
Expand one time branch. 3. Collapse the product branch. 4. Confirm time
expansion remains unchanged. 5. Expand the product branch again. 6.
Confirm the time projection remains unchanged.

**Scenario E --- Scale** 1. Load representative data for 50,000 product
combinations. 2. Expand several branches to product-name level. 3.
Expand a time range to weekly columns. 4. Scroll vertically and
horizontally. 5. Confirm the UI remains responsive and does not render
the entire logical matrix at once.

## 14. Acceptance criteria

The initial implementation is acceptable when:

-   [ ] Product hierarchy supports up to 10 configurable levels.
-   [ ] Time hierarchy supports Year → Quarter → Month → Week.
-   [ ] Measures appear as rows, never as time columns.
-   [ ] Measures appear beneath each currently visible product member.
-   [ ] A parent product member displays measures aggregated across its
    descendants.
-   [ ] Expanding a product member replaces its parent-level measure
    rows with child product members and their measures.
-   [ ] Global drill-down and selective drill-down are both supported.
-   [ ] Mixed product hierarchy levels can coexist in one view.
-   [ ] Global and selective time expansion are both supported.
-   [ ] Mixed time hierarchy levels can coexist in one view.
-   [ ] Product and time expansion states are independent.
-   [ ] Aggregation is measure-specific and tested.
-   [ ] Calendar period membership is explicit and deterministic.
-   [ ] Grid rendering is virtualized.
-   [ ] Product/measure columns can remain frozen while time columns
    scroll.
-   [ ] The grid library is selected only after the proof of concept
    validates the required behavior.
-   [ ] Parent-level edit behavior is explicitly disabled or governed by
    an approved allocation policy.
-   [ ] The implementation has unit, integration, and end-to-end tests
    for the core scenarios.

## 15. Open decisions for product owner / implementation agent

Do not silently invent business rules for these items. Record a proposed
default and request confirmation where necessary.

1.  **Parent-level editing:** Are aggregated parent cells read-only, or
    should edits be allocated to child products? If allocated, what is
    the allocation method?
2.  **Aggregation by measure:** Confirm the aggregation rule for each
    measure, especially non-additive measures.
3.  **Calendar:** Gregorian or fiscal calendar? What is the week
    numbering convention and assignment rule for weeks spanning months?
4.  **Global-depth precedence:** When a user changes global depth after
    selectively expanding nodes, should local overrides be cleared,
    retained, or adjusted?
5.  **Measure-group collapse:** Should the measure rows under each
    product member be collapsible? Default recommendation: visible.
6.  **Filtering semantics:** Should parent aggregates reflect all
    descendants or only descendants remaining after filters? Make the
    behavior explicit.
7.  **Scenarios:** Is scenario selection required in the first release,
    or should the data model merely support it?
8.  **Persistence of view state:** Should expansion, filters, and
    selected hierarchy depths persist per user/worksheet?
9.  **Editing workflow:** Immediate save or staged edits with
    Save/Cancel?
10. **Additional dimensions:** Is product the only row dimension in the
    first release, or should the architecture support additional row
    dimensions later?

## 16. Implementation guidance for builder agents

Work in small, testable increments. Recommended order:

1.  Define domain types and sample data for product, measure, period,
    and planning values.
2.  Implement and unit-test the product hierarchy projection.
3.  Implement and unit-test the time hierarchy projection.
4.  Implement measure-row generation beneath visible product members.
5.  Implement aggregation independently of the UI.
6.  Build a small static matrix using the projections and aggregated
    values.
7.  Evaluate grid libraries with the proof-of-concept acceptance
    scenarios.
8.  Add virtualization, frozen columns, keyboard interaction, and cell
    editing.
9.  Connect the backend and add loading/error states.
10. Benchmark with representative large data and optimize based on
    measurements.

Keep the hierarchy and aggregation engines framework-independent where
practical. Do not place core business logic in React components or grid
callbacks.

### Required design principle

**The grid renders a projection of the planning model; it does not
define the planning model.**

Product expansion determines which product members are visible. Each
visible product member gets its own measure rows. Time expansion
determines which periods are visible as columns. Each cell is the
correctly aggregated value for that product member, measure, and time
period. Product and time expansion operate independently.

## 17. Later releases (to be scoped)

These features are **not part of the first release**. Each is named here
with its target release, but none is defined yet. Do not build any of them
until it has a product definition here and a design in the tech spec.
Defining them is tracked by #217.

Each feature is defined in four steps:

1.  A product definition in this spec: the problem, who it is for,
    behaviour, rules, edge cases and acceptance criteria. Open questions
    go to the product owner (§15), not into invented rules.
2.  A design in the tech spec: a decision row in §3, then the model,
    storage, API, UI, performance, security and cost impact.
3.  UI spec entries for any new page, panel or control.
4.  Build issues with acceptance criteria, tests and dependencies, added
    to tech spec §16.

### 17.1 Release 2

| Feature | Source | Today |
|---|---|---|
| **Live editing together:** other users' edits appear without a reload, presence (who else has the worksheet open), and how conflicts are shown | §3 | Each edit saves at once. The client polls for new versions every 60 s and on focus. A stale edit is rejected as a conflict (TS D9, §10.3). |
| **Admin › Imports page** (`/admin/imports`): job list, status, report and upload | UI spec §3.1, §3.3 | The import API exists (#40). The route is listed, but the page has no layout and no issue. |
| **Server-read idempotency keys** on `PATCH /cells` and `POST /holds` | TS D26 (5), §6.4 | The API accepts the keys, but the HTTP layer does not read them. |
| **Collapsible measure rows** under each row member | §15 (5), TS D5 | Measures are always visible in v1. |
| **Conditional formatting** by measure | §6.3 | Not designed. |
| **Measures without a time dimension**, and how they show when columns are time | TS D14 | Every measure includes time. |
| **Charts** for a worksheet selection, smaller than a BI suite | §3 | Not designed. The theme already has chart tokens (UI spec §2). |

### 17.2 Release 3

| Feature | Source | Today |
|---|---|---|
| **Formulas:** calculated measures or cell formulas, and how they aggregate and spread | §3 | Measures hold stored values only. |
| **Statistical forecasting:** generating a baseline measure | §3 | Baselines are imported (TS D21). |
| **Drag-and-drop pivot:** moving dimensions between rows, columns and slicers per view | §3, TS D10 | Admins fix the rows and slicers per worksheet. Columns are always time. |
| **Split-week allocation** across months as an explicit calendar policy | §5.3, TS D3 | A week belongs wholly to one month. |
| **Separate AWS accounts** per environment | TS D18, §17 | Dev and prod share one account, split by prefix and IAM. |
| **Reattribution:** a page that records a change of a main item's attribute value (for example a server type moving from one vendor to another) with a **changeover date**. Measure values before that date stay with the old value; values from that date on go to the new value, in totals, grouping and history. | #225 | A changed attribute value applies to all weeks at once, and history shows today's value (#225). |

Cell edit history in the grid is not listed here. It is designed (UI spec
§5.4, TS §8.5) and is open issue #106 in the current release.
