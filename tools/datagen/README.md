# @demandpro/datagen

Deterministic, seeded generator for test and benchmark data on the generic model (tech spec §5).
One seed always produces **byte-identical** files: all randomness comes from a seeded generator
(`src/prng.ts`), never from the clock or `Math.random`, and every purpose draws from its own
stream, so changing one measure or dimension does not shift any other number.

## Usage

```sh
# 1k intersections (the default), 2 years of weeks, 5 measures in 2 cubes
pnpm --filter @demandpro/datagen generate --out /tmp/demandpro-1k

# 10k and 50k (generated on demand, not committed): 50k takes about 3 s and writes about 65 MB
pnpm --filter @demandpro/datagen generate --preset 10k --out /tmp/demandpro-10k
pnpm --filter @demandpro/datagen generate --preset 50k --seed 7 --out /tmp/demandpro-50k

# Check any fixture directory against the importer's validation rules
pnpm --filter @demandpro/datagen validate /tmp/demandpro-50k
```

| Option                | Meaning                                                                             |
| --------------------- | ----------------------------------------------------------------------------------- |
| `--preset`            | `small` / `1k` (default), `medium` / `10k`, `large` / `50k`                         |
| `--seed <n>`          | Seed (default `20260101`)                                                           |
| `--intersections <n>` | Overrides the intersection count of the first cube                                  |
| `--config <file>`     | JSON merged over the preset: any of `dimensions`, `time`, `scenarios`, `cubes`, ... |
| `--no-values`         | Writes the model and intersections only                                             |

From code: `generateFixture(config, sink)` with a `DirectorySink` or `MemorySink`, and
`validateFixture(reader)`. `presetConfig('small' | 'medium' | 'large', seed)` returns a complete,
editable configuration; `DatagenConfigSchema` documents every option (dimensions with up to 10
levels, per-level fan-out and variance, cubes, measures, intersection counts, time configuration).

## Default fixture

Product × Location, two years of
weeks (2025 and 2026, 105 ISO weeks, closed through 2025-12-31), and five measures in two cubes:

| Cube    | Dimensions         | Measures                                                |
| ------- | ------------------ | ------------------------------------------------------- |
| Demand  | Product × Location | Unconstrained, P50, Consensus (editable), Actual Orders |
| Pricing | Product            | Avg Selling Price (average, with `last` over time)      |

Product is the main item with the attributes Category, Family and Type (the levels of the
generated tree) and the free-form `segment`, `rank` and `active`. Location is the main item Site
with Region, Country and the same three free-form attributes.

Unconstrained is seasonal, trending and noisy with occasional zeros. P50 and Consensus are
derived from it, and Actual Orders exists only in closed weeks (open weeks are empty, which is
null and not zero). Demand has 1,000, 10,000 or 50,000 intersections out of Product × Location
leaf combinations; Pricing has every product. The Baseline scenario carries the values; Working
Forecast is defined and empty.

`fixtures/small/` is the committed 1k fixture (about 1.5 MB). A test regenerates it and fails
if it differs, so it is never stale. Regenerate it after an intentional change with:

```sh
pnpm --filter @demandpro/datagen fixtures:small
```

## Cloud hardware demo fixture

`fixtures/hardware/` is a demo dataset for cloud infrastructure planning (#210): 200 server types
in 10 CPU families, their components with quantity per server, and two years of weekly demand.
It is about 2.5 MB and uses the same CSV formats, so the seed loads it like any other fixture.

| Dimension | Main item and attributes                                            | Main items                      |
| --------- | ------------------------------------------------------------------- | ------------------------------- |
| Server    | Server type, with Family, Vendor and the catalog's facts (CPU, ...) | 200 server types in 10 families |
| Component | Part, with Category and the part's facts                            | 500 parts in 10 categories      |
| Location  | Data center, with Region                                            | 9 data centers in 4 regions     |

A vendor is one value of the Vendor attribute, whichever family its server types are in, so
`ALTOS-COMPUTING` is one value shared by every Altos Computing server type.

| Cube              | Dimensions           | Measures                                                       |
| ----------------- | -------------------- | -------------------------------------------------------------- |
| Server Demand     | Server × Location    | Unconstrained Demand, Consensus Build Plan (editable), Actuals |
| Component Demand  | Component × Location | Gross Requirement, Actual Consumption                          |
| Bill of Materials | Server × Component   | Quantity Per Server (`last` over time)                         |

Families: AMD EPYC Turin, Genoa (with Siena), Milan and Rome; Intel Xeon 6 and Xeon Scalable 5th,
4th, 3rd and 2nd generation; Arm (Ampere, Huawei Kunpeng and AWS Graviton). The horizon is 2026 and
2027 by ISO week, closed through 2026-12-27: 2026 has actuals, 2027 is the plan.

What is real and what is derived:

| Data                                   | Source                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| Server model, vendor, CPU, sockets     | SPEC CPU2017 integer rate results (190 types)                                |
| DIMM count, size, speed, rank          | SPEC result memory line                                                      |
| Boot drive                             | SPEC result storage line; a mirrored 480 GB M.2 pair when it ran from memory |
| Data drives and network bandwidth      | The AWS bare-metal instance type of the same CPU generation                  |
| Graviton server types (10)             | AWS bare-metal Graviton instance types; their DIMM layout is derived         |
| Chassis, motherboard, PSU, NIC, cables | Rules in `src/hardware_fixture.ts` (rack units, power estimate, bandwidth)   |
| Rack rails and rack space              | Rack units of the chassis                                                    |
| Demand                                 | Synthetic, from the seed: new families ramp up, old families wind down       |

AWS sells no local drives on Genoa, Milan and Rome bare-metal types, so those servers have a
boot drive and no data drives. Component Demand is the consensus (and actual) server demand of
each data center times the quantity per server. It is computed when the fixture is built, so an
edit to the consensus in the app does not flow into it.

The fixture is built in two steps. The catalog (`data/hardware_catalog.json`) holds the facts
picked from the sources; the fixture is built from the catalog alone, and a test fails if the
committed fixture differs from what the builder writes.

```sh
# 1. Pick the 200 server types (only needed to refresh the sources)
curl -o spec.csv 'https://www.spec.org/cgi-bin/osgresults?conf=rint2017;op=dump;format=csvdump'
aws ec2 describe-instance-types --filters Name=bare-metal,Values=true --output json > metal.json
pnpm --filter @demandpro/datagen exec tsx src/cli.ts hardware catalog \
  --spec spec.csv --aws metal.json --out data/hardware_catalog.json

# 2. Build the fixture from the catalog
pnpm --filter @demandpro/datagen fixtures:hardware

# Load it into the local API (memory stores) or an environment
DEMANDPRO_SEED_DIR="$PWD/tools/datagen/fixtures/hardware" pnpm dev
pnpm --filter @demandpro/api db:seed --dir ../../tools/datagen/fixtures/hardware
```

The seed only writes into an environment without a model, and it creates the "Demand review"
worksheet over Server Demand. It loads the value lists, then the main items files through the `items` import, so the
seeded model is in the attribute format without a conversion.

### Sources and terms

Neither source is open source. Both are public, and the fixture keeps a reference to each fact.

- **SPEC CPU2017 results**, © Standard Performance Evaluation Corporation, published at
  [spec.org](https://www.spec.org/cpu2017/results/). Only system configuration fields are used,
  not benchmark scores, under SPEC's [fair use rules](https://www.spec.org/fairuse.html). Each
  SPEC server type links to its result page in the `reference` attribute.
- **AWS EC2 instance types**, from the public EC2 API (`DescribeInstanceTypes`) and the
  [instance type pages](https://aws.amazon.com/ec2/instance-types/), under the AWS site terms.
  Each server type names the bare-metal type its drive and network profile comes from in the
  `awsProfile` attribute.

## CSV formats

This is the contract for the importer (#13). Files are UTF-8, comma separated, LF terminated,
with a header row and RFC 4180 quoting. An empty field is null. Fields never contain line breaks.
The exact columns are in `src/formats.ts`.

| File                       | Columns                                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `dimensions.csv`           | `code`, `name`, `main_item` (the main item's name, for example `Server Type`)                                                                |
| `attributes.csv`           | `dimension_code`, `code`, `name`, `worksheet_row` (`true` for an attribute a worksheet groups its rows by)                                   |
| `attribute_values.csv`     | `dimension_code`, `attribute_code`, `code`, `description`: the value lists of every attribute                                                |
| `items_<dimension>.csv`    | The main items file of tech spec §5: `code`, `name`, then one column per attribute code, in the order of `attributes.csv`                    |
| `time_configuration.csv`   | `type`, `week_start_day`, `horizon_start_year`, `horizon_end_year`, `fiscal_year_start_month`, `fiscal_year_start_weekday`, `closed_through` |
| `scenarios.csv`            | `code`, `name`, `is_default`                                                                                                                 |
| `cubes.csv`                | `code`, `name`, `dimension_codes` (pipe separated, in cube order)                                                                            |
| `measures.csv`             | `cube_code`, `code`, `name`, `display_order`, `aggregation`, `editable`, `spread_fallback`, `validation`, `number_format`                    |
| `intersections_<cube>.csv` | One column per cube dimension (named by its code) holding main item codes                                                                    |
| `values_<cube>.csv`        | `scenario_code`, `measure_code`, one column per cube dimension, then one column per week code                                                |
| `manifest.json`            | Resolved configuration, counts, and row count, size and SHA-256 of every file                                                                |

- `items_<dimension>.csv`: one row per main item, in display order. Each column after `name` holds
  value codes of one attribute; an empty cell is the blank value `-`. The generator cuts it from
  the dimension's tree: every leaf is a main item, every level above the deepest is an attribute
  whose values are the names of the ancestors at that level (as codes: upper case, runs of other
  characters become `-`, so "Altos Computing" is `ALTOS-COMPUTING`), and every free-form attribute
  of the leaves is an attribute too, its cells the values as text. A free-form key whose code a
  level attribute already has is left out. The `items` import reads the file as it is (tech spec
  §5) and rejects a value code its attribute's list does not have (#264), so the lists in
  `attribute_values.csv` come first.
- `attribute_values.csv`: the value lists of every attribute, in the order of their first main
  item. A value of an attribute cut from a level is described by the name of the level member it
  came from ("Altos Computing" for `ALTOS-COMPUTING`); a free-form value is its own code and
  description. The seed imports each list as the attribute value file (`code,description`, tech
  spec §5) before the main items files.
- `attributes.csv`: the attributes of each dimension with their display names, so the seed can
  create them with the names the levels had (`Category`, not `CATEGORY`) before it imports the
  items.
- `measures.csv`: `aggregation`, `validation` and `number_format` are JSON shaped like the domain
  types (`packages/domain`). Aggregation overrides name dimensions by **code**, and `TIME` is the
  time dimension.
- `values_<cube>.csv` is a matrix with one row per scenario, measure and intersection, and one
  column per week of the horizon (codes from `packages/calendar`, for example `Y2025-W01`). A cell
  is a decimal number with the measure's decimals, or empty for no data. This keeps the 50k fixture
  at about 65 MB instead of about 1 GB in a long format.

## Validation

`validateFixture` applies the checks of tech spec §5 step 2 to a fixture: main items files whose
columns are the dimension's attributes, cells whose value is not in the attribute's list, duplicate main item codes, attribute codes, intersections
that point to unknown main items, unknown codes anywhere, duplicate rows, measures checked against their cube with the domain's own schema, and
value cells against each measure's validation and decimals. It streams the value files, so the 50k
fixture validates in about 3 s. The importer (#13) is expected to apply the same rules and should
be tested against `fixtures/small`.
