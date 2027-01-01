import { generateTimeMembers } from '@demandpro/calendar';
import type { TimeConfiguration } from '@demandpro/domain';
import { createHash } from 'node:crypto';
import { MeasureSpecSchema, TIME_DIMENSION_CODE, type MeasureSpec } from './config';
import { csvRow } from './csv';
import { DIMENSION_CODE_SEPARATOR, FILES, HEADERS, VALUES_KEY_COLUMNS } from './formats';
import { buildAllItems, writeItemFiles, type TreeDimension } from './items';
import type { ManifestFile } from './generate';
import {
  FAMILIES,
  type CatalogServer,
  type DriveSpec,
  type FamilyCode,
  type HardwareCatalog,
} from './hardware_catalog';
import { streamFor } from './prng';
import { FileWriter, type FixtureSink } from './sink';
import { formatSeries, generateSeries, type WeekInfo } from './values';

/**
 * Turns the hardware catalog into a fixture (#210):
 *
 * - SERVER: Family › Vendor › Server type, with the CPU, memory and drives as attributes.
 * - COMPONENT: Category › Part (CPU, DRAM, SSD, HDD, chassis, motherboard, PSU, NIC, cable,
 *   rack).
 * - LOCATION: Region › Data center.
 * - SERVER_DEMAND (Server × Location): unconstrained, consensus (editable) and actual units.
 * - COMPONENT_DEMAND (Component × Location): gross requirement and actual consumption, the
 *   server demand exploded through the bill of materials.
 * - BOM (Server × Component): quantity per server, the same in every week.
 *
 * CPU, DIMM and drive quantities come from the catalog (SPEC and AWS). The chassis,
 * motherboard, power supplies, network cards, cables and rack space are derived from them by
 * the rules below, and the demand is synthetic, drawn from the seed.
 */

export const HARDWARE_SEED = 20261229;

export const HARDWARE_TIME: TimeConfiguration = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2026,
  horizonEndYear: 2027,
  // 2026 is history (actuals); 2027 is the plan. ISO week 53 of 2026 starts on 28 December.
  closedThrough: '2026-12-27',
};

export const COMPONENT_CATEGORIES = [
  { code: 'CPU', name: 'CPU' },
  { code: 'DRAM', name: 'DRAM' },
  { code: 'SSD', name: 'SSD' },
  { code: 'HDD', name: 'HDD' },
  { code: 'CHASSIS', name: 'Chassis' },
  { code: 'MOTHERBOARD', name: 'Motherboard' },
  { code: 'PSU', name: 'Power supply' },
  { code: 'NIC', name: 'Network card' },
  { code: 'CABLE', name: 'Cable' },
  { code: 'RACK', name: 'Rack' },
] as const;
type CategoryCode = (typeof COMPONENT_CATEGORIES)[number]['code'];

export const DATA_CENTERS = [
  { region: 'NA', regionName: 'North America', code: 'DC-PDX1', name: 'Portland 1' },
  { region: 'NA', regionName: 'North America', code: 'DC-IAD1', name: 'Ashburn 1' },
  { region: 'NA', regionName: 'North America', code: 'DC-DFW1', name: 'Dallas 1' },
  { region: 'EU', regionName: 'Europe', code: 'DC-FRA1', name: 'Frankfurt 1' },
  { region: 'EU', regionName: 'Europe', code: 'DC-DUB1', name: 'Dublin 1' },
  { region: 'APAC', regionName: 'Asia Pacific', code: 'DC-SIN1', name: 'Singapore 1' },
  { region: 'APAC', regionName: 'Asia Pacific', code: 'DC-NRT1', name: 'Tokyo 1' },
  { region: 'APAC', regionName: 'Asia Pacific', code: 'DC-SYD1', name: 'Sydney 1' },
  { region: 'LATAM', regionName: 'Latin America', code: 'DC-GRU1', name: 'São Paulo 1' },
] as const;

/** Yearly demand growth by family: new platforms ramp up, old ones wind down. */
const FAMILY_TREND: Readonly<Record<FamilyCode, number>> = {
  TURIN: 0.8,
  GENOA: 0.15,
  MILAN: -0.2,
  ROME: -0.35,
  XEON6: 0.9,
  XEON5: 0.3,
  XEON4: -0.05,
  XEON3: -0.25,
  XEON2: -0.35,
  ARM: 0.6,
};

/** Rough watts per core under load, for sizing the power supplies. */
const WATTS_PER_CORE: Readonly<Record<FamilyCode, number>> = {
  TURIN: 3,
  GENOA: 3.5,
  MILAN: 4.5,
  ROME: 5,
  XEON6: 3.5,
  XEON5: 5,
  XEON4: 5.5,
  XEON3: 6.5,
  XEON2: 7,
  ARM: 1.6,
};

type Scalar = string | number | boolean;

export interface Part {
  readonly code: string;
  readonly name: string;
  readonly category: CategoryCode;
  readonly attributes: Readonly<Record<string, Scalar>>;
}

export interface BomLine {
  readonly part: Part;
  readonly quantity: number;
  /** Where the quantity comes from: the source data, or a rule of this file. */
  readonly basis: 'spec' | 'aws' | 'derived';
}

function key(text: string): string {
  return text
    .toUpperCase()
    .replace(/\+/g, 'P')
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function capacity(gb: number): string {
  return gb >= 1000 ? `${Number((gb / 1000).toFixed(2))} TB` : `${gb} GB`;
}

/** Short form-factor names for part codes: small and large form factor for 2.5in and 3.5in. */
const FORM_KEY: Readonly<Record<DriveSpec['form'], string>> = {
  'M.2': 'M2',
  'U.2': 'U2',
  '2.5in': 'SFF',
  '3.5in': 'LFF',
};

function drivePart(drive: DriveSpec): Part {
  const speed = drive.rpm === undefined ? '' : `${Math.round(drive.rpm / 1000)}K`;
  const code = key(
    `${drive.media}-${drive.interface}-${FORM_KEY[drive.form]}${speed === '' ? '' : `-${speed}`}-${drive.sizeGb}`,
  );
  const name =
    drive.media === 'HDD'
      ? `${capacity(drive.sizeGb)} ${drive.interface} ${speed === '' ? '' : `${speed} `}${drive.form} HDD`
      : `${capacity(drive.sizeGb)} ${drive.interface} ${drive.form} SSD`;
  return {
    code,
    name,
    category: drive.media,
    attributes: {
      capacityGb: drive.sizeGb,
      interface: drive.interface,
      formFactor: drive.form,
      ...(drive.rpm === undefined ? {} : { rpm: drive.rpm }),
    },
  };
}

/** Rack units of a server: from the model name where vendors encode it, else from its size. */
export function rackUnits(server: CatalogServer): number {
  const model = server.model;
  const explicit = /\b([1-8])U\b/i.exec(model);
  if (explicit !== null) {
    return Number(explicit[1]);
  }
  const digit = (pattern: RegExp): number | undefined => {
    const match = pattern.exec(model);
    return match === null ? undefined : Number(match[1]);
  };
  switch (server.vendor) {
    case 'Supermicro': {
      const units = digit(/(?:SYS|AS|Server)\s*-?\s*([1-5])\d{3}/i);
      if (units !== undefined) {
        return units;
      }
      break;
    }
    case 'Dell': {
      const series = digit(/\bR([6-9])\d\d/i);
      if (series !== undefined) {
        return { 6: 1, 7: 2, 8: 2, 9: 3 }[series] ?? 2;
      }
      if (/\bXE9[67]/i.test(model)) {
        return 6;
      }
      break;
    }
    case 'HPE': {
      const dl = /\bDL(\d)(\d)\d/i.exec(model);
      if (dl !== null) {
        if (dl[1] === '3') {
          return dl[2] === '2' || dl[2] === '6' ? 1 : 2;
        }
        return dl[1] === '5' && dl[2] === '8' ? 4 : dl[1] === '1' ? 1 : 2;
      }
      break;
    }
    case 'Lenovo': {
      const sr = /\bSR(\d)(\d)\d/i.exec(model);
      if (sr !== null) {
        if (sr[1] === '6') {
          return Number(sr[2]) <= 4 ? 1 : 2;
        }
        return sr[1] === '9' ? 4 : 2;
      }
      if (/\bST\d/i.test(model)) {
        return 4;
      }
      break;
    }
    case 'Cisco': {
      const c = /\bC2([24])\d/i.exec(model);
      if (c !== null) {
        return c[1] === '2' ? 1 : 2;
      }
      if (/\b[XB]\d{3}/i.test(model)) {
        return 1;
      }
      break;
    }
    case 'AWS':
      return server.cpu.chips > 1 || (server.aws?.dataDrives?.count ?? 0) > 4 ? 2 : 1;
  }
  if (server.cpu.chips >= 4) {
    return server.cpu.chips;
  }
  const drives = (server.aws?.dataDrives?.count ?? 0) + (server.bootDrives?.count ?? 0);
  return server.memory.dimms > 16 || drives > 8 ? 2 : 1;
}

/** Estimated load in watts: CPUs, DIMMs, drives and a fixed share for board, fans and NICs. */
export function estimatedWatts(server: CatalogServer): number {
  const perChip = Math.min(
    500,
    Math.max(90, server.cpu.coresPerChip * WATTS_PER_CORE[server.family]),
  );
  const drives = (server.bootDrives?.count ?? 0) + (server.aws?.dataDrives?.count ?? 0);
  return Math.round(server.cpu.chips * perChip + server.memory.dimms * 6 + drives * 12 + 150);
}

const PSU_CLASSES = [800, 1100, 1600, 2000, 2400, 2700, 3200];

/** Redundant (N+N) power supplies, each able to carry the whole server with 25% headroom. */
export function powerSupplies(watts: number): { watts: number; count: number } {
  const needed = watts * 1.25;
  const largest = PSU_CLASSES[PSU_CLASSES.length - 1] as number;
  const size = PSU_CLASSES.find((value) => value >= needed) ?? largest;
  return { watts: size, count: 2 * Math.max(1, Math.ceil(needed / largest)) };
}

const NICS = [
  { gbps: 25, ports: 2, cage: 'SFP28' },
  { gbps: 100, ports: 2, cage: 'QSFP28' },
  { gbps: 200, ports: 2, cage: 'QSFP56' },
  { gbps: 400, ports: 2, cage: 'QSFP112' },
] as const;

/** Network cards for the server's bandwidth: the smallest card type that needs at most two. */
export function networkCards(gbps: number): { nic: (typeof NICS)[number]; count: number } {
  for (const nic of NICS) {
    const count = Math.ceil(gbps / (nic.gbps * nic.ports));
    if (count <= 2) {
      return { nic, count: Math.max(1, count) };
    }
  }
  const nic = NICS[NICS.length - 1] as (typeof NICS)[number];
  return { nic, count: Math.ceil(gbps / (nic.gbps * nic.ports)) };
}

/** Bandwidth of servers without an AWS match (Rome has no bare-metal type): by platform age. */
const DEFAULT_GBPS: Readonly<Record<FamilyCode, number>> = {
  TURIN: 100,
  GENOA: 50,
  MILAN: 50,
  ROME: 25,
  XEON6: 100,
  XEON5: 50,
  XEON4: 50,
  XEON3: 50,
  XEON2: 25,
  ARM: 50,
};

const MAX_SINGLE_CHASSIS_UNITS = 6;

const DEFAULT_BOOT: DriveSpec = {
  count: 2,
  sizeGb: 480,
  media: 'SSD',
  interface: 'NVMe',
  form: 'M.2',
};

/** The bill of materials of one server type. */
export function billOfMaterials(server: CatalogServer): BomLine[] {
  const lines: BomLine[] = [];
  const add = (part: Part, quantity: number, basis: BomLine['basis']): void => {
    const existing = lines.findIndex((line) => line.part.code === part.code);
    if (existing === -1) {
      lines.push({ part, quantity, basis });
    } else {
      const line = lines[existing] as BomLine;
      lines[existing] = { ...line, quantity: line.quantity + quantity };
    }
  };
  const source = server.source;
  const { cpu, memory } = server;

  add(
    {
      code: `CPU-${key(cpu.name.replace(/^(AMD|Intel|AWS|Huawei|NVIDIA)\s+/i, ''))}`,
      name: cpu.name,
      category: 'CPU',
      attributes: {
        family: server.family,
        cores: cpu.coresPerChip,
        ...(cpu.mhz > 0 ? { baseMhz: cpu.mhz } : {}),
        socket: cpu.socket,
      },
    },
    cpu.chips,
    source,
  );

  const organization = memory.organization === '' ? '' : ` ${memory.organization}`;
  add(
    {
      code: key(
        `DIMM-${memory.generation}-${memory.speed}-${memory.dimmGb}G-${memory.kind}${organization}`,
      ),
      name: `${memory.dimmGb} GB ${memory.generation}-${memory.speed} ${memory.kind}${organization}`,
      category: 'DRAM',
      attributes: {
        capacityGb: memory.dimmGb,
        generation: memory.generation,
        speedMts: memory.speed,
        kind: memory.kind,
        ...(memory.organization === '' ? {} : { organization: memory.organization }),
      },
    },
    memory.dimms,
    server.memoryDerived ? 'derived' : source,
  );

  // AWS Nitro hosts boot from the network; every other server has local boot media.
  if (server.source === 'spec') {
    const boot = server.bootDrives ?? DEFAULT_BOOT;
    add(drivePart(boot), boot.count, server.bootDrives === null ? 'derived' : 'spec');
  }
  if (server.aws?.dataDrives) {
    add(drivePart(server.aws.dataDrives), server.aws.dataDrives.count, 'aws');
  }

  const units = rackUnits(server);
  // Systems taller than 6U are scale-up servers built from 4U chassis modules.
  const module = units > MAX_SINGLE_CHASSIS_UNITS ? 4 : units;
  const modules = Math.ceil(units / module);
  const vendorKey = key(server.vendor);
  add(
    {
      code: `CHS-${vendorKey}-${module}U`,
      name: `${server.vendor} ${module}U rack chassis`,
      category: 'CHASSIS',
      attributes: { vendor: server.vendor, rackUnits: module },
    },
    modules,
    'derived',
  );
  add(
    {
      code: `MB-${vendorKey}-${key(cpu.socket)}-${cpu.chips}S`,
      name: `${server.vendor} ${cpu.chips}-socket ${cpu.socket} motherboard`,
      category: 'MOTHERBOARD',
      attributes: { vendor: server.vendor, socket: cpu.socket, sockets: cpu.chips },
    },
    1,
    'derived',
  );

  const psu = powerSupplies(estimatedWatts(server));
  add(
    {
      code: `PSU-${psu.watts}W`,
      name: `${psu.watts} W Titanium power supply`,
      category: 'PSU',
      attributes: { watts: psu.watts },
    },
    psu.count,
    'derived',
  );
  const cord = psu.watts <= 1600 ? 'C13' : 'C19';
  add(
    {
      code: `CBL-PWR-${cord}-2M`,
      name: `Power cord ${cord} to ${cord === 'C13' ? 'C14' : 'C20'}, 2 m`,
      category: 'CABLE',
      attributes: { kind: 'power', connector: cord, lengthM: 2 },
    },
    psu.count,
    'derived',
  );

  const gbps = server.aws?.networkGbps ?? DEFAULT_GBPS[server.family];
  const { nic, count } = networkCards(gbps);
  add(
    {
      code: `NIC-${nic.ports}X${nic.gbps}G-${nic.cage}`,
      name: `${nic.ports}-port ${nic.gbps}GbE ${nic.cage} network card`,
      category: 'NIC',
      attributes: { ports: nic.ports, gbps: nic.gbps, cage: nic.cage },
    },
    count,
    'derived',
  );
  add(
    {
      code: `CBL-DAC-${nic.gbps}G-${nic.cage}-3M`,
      name: `${nic.gbps}G ${nic.cage} direct-attach copper cable, 3 m`,
      category: 'CABLE',
      attributes: { kind: 'network', gbps: nic.gbps, cage: nic.cage, lengthM: 3 },
    },
    count * nic.ports,
    'derived',
  );

  add(
    {
      code: `RCK-RAIL-${module}U`,
      name: `Sliding rail kit, ${module}U`,
      category: 'RACK',
      attributes: { rackUnits: module },
    },
    modules,
    'derived',
  );
  add(
    {
      code: 'RCK-SPACE-U',
      name: 'Rack space, 1U of a 42U rack',
      category: 'RACK',
      attributes: { rackUnitsPerRack: 42 },
    },
    units,
    'derived',
  );
  return lines;
}

function serverName(server: CatalogServer): string {
  const chips = server.cpu.chips > 1 ? `${server.cpu.chips}× ` : '';
  const cpu = server.cpu.name.replace(/^(AMD|Intel|AWS|Huawei|NVIDIA)\s+/i, '');
  return `${server.vendor} ${server.model} · ${chips}${cpu}`;
}

function driveText(drive: DriveSpec | null | undefined): string {
  return drive === null || drive === undefined
    ? 'none'
    : `${drive.count} × ${capacity(drive.sizeGb)} ${drive.interface} ${drive.media}`;
}

function serverAttributes(server: CatalogServer): Record<string, Scalar> {
  return {
    source: server.source === 'spec' ? 'SPEC CPU2017' : 'AWS EC2',
    vendor: server.vendor,
    model: server.model,
    cpu: server.cpu.name,
    sockets: server.cpu.chips,
    cores: server.cpu.chips * server.cpu.coresPerChip,
    memoryGb: server.memory.totalGb,
    dimms: `${server.memory.dimms} × ${server.memory.dimmGb} GB ${server.memory.generation}-${server.memory.speed}`,
    bootDrives:
      server.source === 'aws' ? 'network boot' : driveText(server.bootDrives ?? DEFAULT_BOOT),
    dataDrives: driveText(server.aws?.dataDrives),
    networkGbps: server.aws?.networkGbps ?? DEFAULT_GBPS[server.family],
    rackUnits: rackUnits(server),
    ...(server.aws === null ? {} : { awsProfile: server.aws.instanceType }),
    ...(server.published === '' ? {} : { published: server.published }),
    ...(server.reference === '' ? {} : { reference: server.reference }),
  };
}

interface Member {
  readonly dimension: string;
  readonly code: string;
  readonly name: string;
  readonly parent: string;
  readonly depth: number;
  readonly sortOrder: number;
  readonly attributes?: Readonly<Record<string, Scalar>>;
}

/** The members of one dimension as the tree its main items file is cut from. */
function treeOf(
  code: string,
  name: string,
  levels: readonly string[],
  members: readonly Member[],
): TreeDimension {
  return {
    code,
    name,
    levels,
    members: members
      .filter((member) => member.dimension === code)
      .map((member) => ({
        code: member.code,
        name: member.name,
        parentCode: member.parent,
        depth: member.depth,
        attributes: member.attributes,
      })),
  };
}

const units = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

function measure(input: unknown): MeasureSpec {
  return MeasureSpecSchema.parse(input);
}

function demandMeasures(family: FamilyCode): MeasureSpec[] {
  return [
    measure({
      code: 'UNCONSTRAINED',
      name: 'Unconstrained Demand',
      aggregation: { default: 'sum' },
      editable: false,
      numberFormat: units,
      validation: { min: 0, integer: true },
      profile: {
        kind: 'demand',
        base: { min: 1, max: 40 },
        seasonality: 0.2,
        trend: FAMILY_TREND[family],
        noise: 0.25,
        zeroRate: 0.04,
      },
    }),
    measure({
      code: 'CONSENSUS',
      name: 'Consensus Build Plan',
      aggregation: { default: 'sum' },
      editable: true,
      numberFormat: units,
      validation: { min: 0, integer: true },
      profile: {
        kind: 'derived',
        from: 'UNCONSTRAINED',
        factor: { min: 0.85, max: 1 },
        noise: 0.05,
      },
    }),
    measure({
      code: 'ACTUAL_UNITS',
      name: 'Actual Units Built',
      aggregation: { default: 'sum' },
      editable: false,
      numberFormat: units,
      validation: { min: 0, integer: true },
      profile: { kind: 'actuals', from: 'CONSENSUS', noise: 0.08 },
    }),
  ];
}

const COMPONENT_MEASURES = [
  { code: 'GROSS_REQUIREMENT', name: 'Gross Requirement', from: 'CONSENSUS' },
  { code: 'ACTUAL_CONSUMPTION', name: 'Actual Consumption', from: 'ACTUAL_UNITS' },
] as const;

interface CubeDefinition {
  readonly code: string;
  readonly name: string;
  readonly dimensions: readonly string[];
  readonly measures: ReadonlyArray<{
    readonly code: string;
    readonly name: string;
    readonly aggregation: unknown;
    readonly editable: boolean;
  }>;
}

// SERVER_DEMAND is the first cube, so the seeded "Demand review" worksheet opens on it.
const CUBES: readonly CubeDefinition[] = [
  {
    code: 'SERVER_DEMAND',
    name: 'Server Demand',
    dimensions: ['SERVER', 'LOCATION'],
    // Only the demand profile differs between families; names and rules are the same.
    measures: demandMeasures('TURIN').map((m) => ({
      code: m.code,
      name: m.name,
      aggregation: m.aggregation,
      editable: m.editable,
    })),
  },
  {
    code: 'COMPONENT_DEMAND',
    name: 'Component Demand',
    dimensions: ['COMPONENT', 'LOCATION'],
    measures: COMPONENT_MEASURES.map((m) => ({
      code: m.code,
      name: m.name,
      aggregation: { default: 'sum' },
      editable: false,
    })),
  },
  {
    code: 'BOM',
    name: 'Bill of Materials',
    dimensions: ['SERVER', 'COMPONENT'],
    measures: [
      {
        code: 'QTY_PER',
        name: 'Quantity Per Server',
        aggregation: {
          default: 'sum',
          overrides: [{ dimensionId: TIME_DIMENSION_CODE, rule: 'last' }],
        },
        editable: false,
      },
    ],
  },
];

export interface HardwareManifest {
  readonly generator: '@demandpro/datagen';
  readonly formatVersion: 1;
  readonly kind: 'hardware';
  readonly seed: number;
  readonly catalog: { readonly servers: number; readonly sha256: string };
  readonly counts: {
    readonly weeks: number;
    readonly members: Readonly<Record<string, number[]>>;
    readonly intersections: Readonly<Record<string, number>>;
    readonly valueRows: number;
  };
  readonly files: readonly ManifestFile[];
}

/** Data centers a server type is built for: two to four, drawn from the seed. */
export function deploymentsOf(seed: number, server: CatalogServer): string[] {
  const rng = streamFor(seed, 'deploy', server.code);
  const pool: string[] = DATA_CENTERS.map((dc) => dc.code);
  const count = rng.int(2, 4);
  const chosen: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const [code] = pool.splice(rng.int(0, pool.length - 1), 1);
    if (code !== undefined) {
      chosen.push(code);
    }
  }
  const order = new Map(DATA_CENTERS.map((dc, index) => [dc.code as string, index]));
  return chosen.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

/** Canonical JSON of the catalog, so its hash does not depend on formatting. */
export function catalogDigest(catalog: HardwareCatalog): string {
  return createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
}

/** Writes the hardware fixture into `sink` and returns its manifest (also written last). */
export async function buildHardwareFixture(
  catalog: HardwareCatalog,
  sink: FixtureSink,
  seed: number = HARDWARE_SEED,
): Promise<HardwareManifest> {
  const files: ManifestFile[] = [];
  const table = async (
    name: string,
    header: readonly string[],
    rows: Iterable<string>,
  ): Promise<ManifestFile> => {
    const writer = new FileWriter(sink, name);
    await writer.line(csvRow(header), true);
    for (const row of rows) {
      await writer.line(row);
    }
    const file = await writer.close();
    files.push(file);
    return file;
  };

  const familyName = new Map<string, string>(FAMILIES.map((f) => [f.code, f.name]));
  const boms = new Map(catalog.servers.map((server) => [server.code, billOfMaterials(server)]));

  // Members ----------------------------------------------------------------------------------
  const members: Member[] = [];
  const counts: Record<string, number[]> = {
    SERVER: [0, 0, 0],
    COMPONENT: [0, 0],
    LOCATION: [0, 0],
  };
  const bump = (dimension: string, depth: number): number => {
    const list = counts[dimension] as number[];
    list[depth] = (list[depth] ?? 0) + 1;
    return list[depth] as number;
  };
  for (const family of catalog.families) {
    const servers = catalog.servers.filter((server) => server.family === family.code);
    if (servers.length === 0) {
      continue;
    }
    const familyCode = `FAM-${family.code}`;
    members.push({
      dimension: 'SERVER',
      code: familyCode,
      name: familyName.get(family.code) ?? family.name,
      parent: '',
      depth: 0,
      sortOrder: bump('SERVER', 0),
    });
    const vendors = [...new Set(servers.map((server) => server.vendor))].sort((a, b) =>
      a.localeCompare(b),
    );
    vendors.forEach((vendor, vendorIndex) => {
      const vendorCode = `VND-${family.code}-${key(vendor)}`;
      bump('SERVER', 1);
      members.push({
        dimension: 'SERVER',
        code: vendorCode,
        name: vendor,
        parent: familyCode,
        depth: 1,
        sortOrder: vendorIndex + 1,
      });
      servers
        .filter((server) => server.vendor === vendor)
        .forEach((server, index) => {
          bump('SERVER', 2);
          members.push({
            dimension: 'SERVER',
            code: server.code,
            name: serverName(server),
            parent: vendorCode,
            depth: 2,
            sortOrder: index + 1,
            attributes: serverAttributes(server),
          });
        });
    });
  }

  const parts = new Map<string, Part>();
  for (const lines of boms.values()) {
    for (const line of lines) {
      parts.set(line.part.code, line.part);
    }
  }
  const usedServers = new Map<string, number>();
  for (const lines of boms.values()) {
    for (const line of lines) {
      usedServers.set(line.part.code, (usedServers.get(line.part.code) ?? 0) + 1);
    }
  }
  const componentLeaves: Part[] = [];
  for (const category of COMPONENT_CATEGORIES) {
    const inCategory = [...parts.values()]
      .filter((part) => part.category === category.code)
      .sort((a, b) => a.code.localeCompare(b.code));
    if (inCategory.length === 0) {
      continue;
    }
    const categoryCode = `CAT-${category.code}`;
    members.push({
      dimension: 'COMPONENT',
      code: categoryCode,
      name: category.name,
      parent: '',
      depth: 0,
      sortOrder: bump('COMPONENT', 0),
    });
    inCategory.forEach((part, index) => {
      bump('COMPONENT', 1);
      componentLeaves.push(part);
      members.push({
        dimension: 'COMPONENT',
        code: part.code,
        name: part.name,
        parent: categoryCode,
        depth: 1,
        sortOrder: index + 1,
        attributes: { ...part.attributes, usedByServerTypes: usedServers.get(part.code) ?? 0 },
      });
    });
  }

  const regions = [...new Map(DATA_CENTERS.map((dc) => [dc.region, dc.regionName])).entries()];
  regions.forEach(([region, regionName]) => {
    const regionCode = `REG-${region}`;
    members.push({
      dimension: 'LOCATION',
      code: regionCode,
      name: regionName,
      parent: '',
      depth: 0,
      sortOrder: bump('LOCATION', 0),
    });
    DATA_CENTERS.filter((dc) => dc.region === region).forEach((dc, index) => {
      bump('LOCATION', 1);
      members.push({
        dimension: 'LOCATION',
        code: dc.code,
        name: dc.name,
        parent: regionCode,
        depth: 1,
        sortOrder: index + 1,
        attributes: { region: regionName },
      });
    });
  });

  // Model files ------------------------------------------------------------------------------
  const built = buildAllItems([
    treeOf('SERVER', 'Server', ['Family', 'Vendor', 'Server Type'], members),
    treeOf('COMPONENT', 'Component', ['Category', 'Part'], members),
    treeOf('LOCATION', 'Location', ['Region', 'Data Center'], members),
  ]);
  await table(
    FILES.dimensions,
    HEADERS.dimensions,
    built.map(({ dimension, items }) => csvRow([dimension.code, dimension.name, items.mainItem])),
  );
  files.push(...(await writeItemFiles(sink, built)));
  await table(FILES.time, HEADERS.time, [
    csvRow([
      HARDWARE_TIME.type,
      HARDWARE_TIME.weekStartDay,
      HARDWARE_TIME.horizonStartYear,
      HARDWARE_TIME.horizonEndYear,
      undefined,
      undefined,
      HARDWARE_TIME.closedThrough,
    ]),
  ]);
  await table(FILES.scenarios, HEADERS.scenarios, [
    csvRow(['BASELINE', 'Baseline', 'true']),
    csvRow(['BUILD_2027', '2027 Build Plan', 'false']),
  ]);
  await table(
    FILES.cubes,
    HEADERS.cubes,
    CUBES.map((cube) =>
      csvRow([cube.code, cube.name, cube.dimensions.join(DIMENSION_CODE_SEPARATOR)]),
    ),
  );
  const validation = JSON.stringify({ min: 0, integer: true });
  const format = JSON.stringify(units);
  await table(
    FILES.measures,
    HEADERS.measures,
    CUBES.flatMap((cube) =>
      cube.measures.map((m, order) =>
        csvRow([
          cube.code,
          m.code,
          m.name,
          order + 1,
          JSON.stringify(m.aggregation),
          m.editable ? 'true' : 'false',
          'equal',
          validation,
          format,
        ]),
      ),
    ),
  );

  // Intersections ----------------------------------------------------------------------------
  const deployments = catalog.servers.flatMap((server) =>
    deploymentsOf(seed, server).map((dc) => ({ server, dc })),
  );
  const componentAt = new Map<string, Set<string>>();
  for (const { server, dc } of deployments) {
    for (const line of boms.get(server.code) ?? []) {
      const set = componentAt.get(line.part.code) ?? new Set<string>();
      set.add(dc);
      componentAt.set(line.part.code, set);
    }
  }
  const componentRows = componentLeaves.flatMap((part) =>
    DATA_CENTERS.filter((dc) => componentAt.get(part.code)?.has(dc.code) === true).map((dc) => ({
      part: part.code,
      dc: dc.code as string,
    })),
  );
  const bomRows = catalog.servers.flatMap((server) =>
    [...(boms.get(server.code) ?? [])]
      .sort(
        (a, b) =>
          componentLeaves.indexOf(a.part) - componentLeaves.indexOf(b.part) ||
          a.part.code.localeCompare(b.part.code),
      )
      .map((line) => ({ server: server.code, line })),
  );

  const intersections = {
    SERVER_DEMAND: deployments.length,
    COMPONENT_DEMAND: componentRows.length,
    BOM: bomRows.length,
  };
  await table(
    FILES.intersections('SERVER_DEMAND'),
    ['SERVER', 'LOCATION'],
    deployments.map(({ server, dc }) => csvRow([server.code, dc])),
  );
  await table(
    FILES.intersections('COMPONENT_DEMAND'),
    ['COMPONENT', 'LOCATION'],
    componentRows.map((row) => csvRow([row.part, row.dc])),
  );
  await table(
    FILES.intersections('BOM'),
    ['SERVER', 'COMPONENT'],
    bomRows.map((row) => csvRow([row.server, row.line.part.code])),
  );

  // Values -----------------------------------------------------------------------------------
  const weeks: WeekInfo[] = generateTimeMembers(HARDWARE_TIME)
    .filter((member) => member.level === 'week')
    .map((member) => ({ code: member.code, closed: member.status === 'closed' }));
  const weekHeader = weeks.map((week) => week.code);
  let valueRows = 0;

  const serverSeries = new Map<string, Map<string, Float64Array>>();
  const serverLines: string[] = [];
  deployments.forEach(({ server, dc }, index) => {
    const sources = new Map<string, Float64Array>();
    for (const spec of demandMeasures(server.family)) {
      const series = generateSeries(seed, 'SERVER_DEMAND', spec, index, weeks, sources);
      sources.set(spec.code, series);
      serverLines.push(
        `BASELINE,${spec.code},${csvRow([server.code, dc])},${formatSeries(series, 0)}`,
      );
    }
    serverSeries.set(`${server.code}|${dc}`, sources);
  });
  valueRows += (
    await table(
      FILES.values('SERVER_DEMAND'),
      [...VALUES_KEY_COLUMNS, 'SERVER', 'LOCATION', ...weekHeader],
      serverLines,
    )
  ).rows;

  // Explode the server demand through the bill of materials, per data center.
  const exploded = new Map<string, Map<string, Float64Array>>();
  for (const { server, dc } of deployments) {
    const sources = serverSeries.get(`${server.code}|${dc}`);
    for (const line of boms.get(server.code) ?? []) {
      const cell = `${line.part.code}|${dc}`;
      const target = exploded.get(cell) ?? new Map<string, Float64Array>();
      exploded.set(cell, target);
      for (const m of COMPONENT_MEASURES) {
        const from = sources?.get(m.from);
        const sum = target.get(m.code) ?? new Float64Array(weeks.length).fill(Number.NaN);
        for (let week = 0; week < weeks.length; week += 1) {
          const value = from?.[week] ?? Number.NaN;
          if (!Number.isNaN(value)) {
            const current = sum[week] as number;
            sum[week] = (Number.isNaN(current) ? 0 : current) + value * line.quantity;
          }
        }
        target.set(m.code, sum);
      }
    }
  }
  const componentLines: string[] = [];
  for (const row of componentRows) {
    const target = exploded.get(`${row.part}|${row.dc}`);
    for (const m of COMPONENT_MEASURES) {
      const series = target?.get(m.code) ?? new Float64Array(weeks.length).fill(Number.NaN);
      componentLines.push(
        `BASELINE,${m.code},${csvRow([row.part, row.dc])},${formatSeries(series, 0)}`,
      );
    }
  }
  valueRows += (
    await table(
      FILES.values('COMPONENT_DEMAND'),
      [...VALUES_KEY_COLUMNS, 'COMPONENT', 'LOCATION', ...weekHeader],
      componentLines,
    )
  ).rows;

  valueRows += (
    await table(
      FILES.values('BOM'),
      [...VALUES_KEY_COLUMNS, 'SERVER', 'COMPONENT', ...weekHeader],
      bomRows.map(
        (row) =>
          `BASELINE,QTY_PER,${csvRow([row.server, row.line.part.code])},${weeks.map(() => row.line.quantity).join(',')}`,
      ),
    )
  ).rows;

  const manifest: HardwareManifest = {
    generator: '@demandpro/datagen',
    formatVersion: 1,
    kind: 'hardware',
    seed,
    catalog: { servers: catalog.servers.length, sha256: catalogDigest(catalog) },
    counts: { weeks: weeks.length, members: counts, intersections, valueRows },
    files,
  };
  await sink.write(FILES.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  await sink.end(FILES.manifest);
  return manifest;
}
