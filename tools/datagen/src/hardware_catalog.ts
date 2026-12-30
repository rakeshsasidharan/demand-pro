import { parseCsvLine } from './csv';
import { hashString } from './prng';

/**
 * The hardware demo catalog (#210): 200 server types in 10 CPU families, picked from public
 * SPEC CPU2017 results and AWS EC2 bare-metal instance types. The catalog holds facts from
 * those sources only. `hardware_fixture.ts` turns it into a fixture and derives everything
 * the sources do not publish (chassis, motherboard, power, network cards, cables, rack space
 * and the demand itself).
 */

export const FAMILIES = [
  { code: 'TURIN', name: 'AMD EPYC 9005 (Turin)', vendor: 'AMD' },
  { code: 'GENOA', name: 'AMD EPYC 9004/8004 (Genoa, Siena)', vendor: 'AMD' },
  { code: 'MILAN', name: 'AMD EPYC 7003 (Milan)', vendor: 'AMD' },
  { code: 'ROME', name: 'AMD EPYC 7002 (Rome)', vendor: 'AMD' },
  { code: 'XEON6', name: 'Intel Xeon 6 (Granite Rapids, Sierra Forest)', vendor: 'Intel' },
  { code: 'XEON5', name: '5th Gen Intel Xeon Scalable (Emerald Rapids)', vendor: 'Intel' },
  { code: 'XEON4', name: '4th Gen Intel Xeon Scalable (Sapphire Rapids)', vendor: 'Intel' },
  { code: 'XEON3', name: '3rd Gen Intel Xeon Scalable (Ice Lake, Cooper Lake)', vendor: 'Intel' },
  { code: 'XEON2', name: '2nd Gen Intel Xeon Scalable (Cascade Lake)', vendor: 'Intel' },
  { code: 'ARM', name: 'Arm (Ampere, NVIDIA Grace, AWS Graviton)', vendor: 'Arm' },
] as const;

export type FamilyCode = (typeof FAMILIES)[number]['code'];

export const SERVERS_PER_FAMILY = 20;

export const SPEC_RESULTS_URL =
  'https://www.spec.org/cgi-bin/osgresults?conf=rint2017;op=dump;format=csvdump';

export type DriveMedia = 'SSD' | 'HDD';
export type DriveInterface = 'NVMe' | 'SAS' | 'SATA';

export interface DriveSpec {
  readonly count: number;
  /** Rounded to the nearest capacity drives are sold in. */
  readonly sizeGb: number;
  readonly media: DriveMedia;
  readonly interface: DriveInterface;
  /** M.2 for boot drives on a riser, U.2 for front-bay NVMe, 2.5in or 3.5in for SAS/SATA. */
  readonly form: 'M.2' | 'U.2' | '2.5in' | '3.5in';
  /** HDD spindle speed. */
  readonly rpm?: number;
}

export interface MemorySpec {
  readonly totalGb: number;
  readonly dimms: number;
  readonly dimmGb: number;
  readonly generation: 'DDR4' | 'DDR5';
  /** MT/s. */
  readonly speed: number;
  readonly kind: 'RDIMM' | 'LRDIMM' | '3DS RDIMM';
  /** Rank and width, for example `2Rx4`; empty when the result does not say. */
  readonly organization: string;
}

export interface CpuSpec {
  /** For example `AMD EPYC 9555` or `Intel Xeon Platinum 8480+`. */
  readonly name: string;
  readonly chips: number;
  readonly coresPerChip: number;
  readonly mhz: number;
  readonly socket: string;
}

export interface AwsProfile {
  /** The bare-metal instance type the drive and network profile comes from. */
  readonly instanceType: string;
  readonly dataDrives: DriveSpec | null;
  readonly networkGbps: number;
}

export interface CatalogServer {
  /** `SRV-<FAMILY>-<nn>`. */
  readonly code: string;
  readonly family: FamilyCode;
  readonly vendor: string;
  readonly model: string;
  readonly source: 'spec' | 'aws';
  /** SPEC disclosure page, or the AWS instance type documentation. */
  readonly reference: string;
  /** Month the result was published (`YYYY-MM`); empty for AWS types. */
  readonly published: string;
  readonly cpu: CpuSpec;
  readonly memory: MemorySpec;
  /** True when the DIMM layout is derived (AWS does not publish it). */
  readonly memoryDerived: boolean;
  /** The drive of the SPEC system under test; null when it ran from memory (tmpfs). */
  readonly bootDrives: DriveSpec | null;
  readonly aws: AwsProfile | null;
}

export interface HardwareCatalog {
  readonly format: 1;
  readonly sources: {
    readonly spec: { readonly url: string; readonly rows: number; readonly usable: number };
    readonly aws: { readonly instanceTypes: number; readonly usable: number };
  };
  readonly families: ReadonlyArray<{ readonly code: FamilyCode; readonly name: string }>;
  readonly servers: readonly CatalogServer[];
}

// ---------------------------------------------------------------------------------------------
// Parsing helpers

/** Capacities drives are sold in, GB. Odd sizes in the sources round to the nearest one. */
const DRIVE_SIZES = [
  120, 128, 150, 200, 240, 256, 300, 400, 450, 480, 500, 512, 600, 800, 900, 960, 1000, 1200, 1600,
  1800, 1920, 2000, 2400, 3200, 3840, 4000, 6000, 6400, 7680, 8000, 10000, 12000, 14000, 15360,
  16000, 18000, 20000, 22000, 24000, 30720,
];

export function standardDriveSize(gb: number): number {
  let best = DRIVE_SIZES[0] as number;
  for (const size of DRIVE_SIZES) {
    if (Math.abs(Math.log(size / gb)) < Math.abs(Math.log(best / gb))) {
      best = size;
    }
  }
  return best;
}

const DIMM_SIZES = [8, 16, 24, 32, 48, 64, 96, 128, 192, 256];

function standardDimmSize(gb: number): number {
  let best = DIMM_SIZES[0] as number;
  for (const size of DIMM_SIZES) {
    if (Math.abs(size - gb) < Math.abs(best - gb)) {
      best = size;
    }
  }
  return best;
}

/** The CPU family of a SPEC processor name, or undefined for families outside the catalog. */
export function classifyProcessor(processor: string): FamilyCode | undefined {
  const name = processor.replace(/\s+/g, ' ');
  const scalable = /Xeon (?:Platinum|Gold|Silver|Bronze) \d(\d)\d\d/i.exec(name);
  if (scalable !== null) {
    return (
      { '2': 'XEON2', '3': 'XEON3', '4': 'XEON4', '5': 'XEON5' } as Record<string, FamilyCode>
    )[scalable[1] as string];
  }
  if (/Xeon 6\d\d\d/i.test(name)) {
    return 'XEON6';
  }
  if (/EPYC 9\d\d5/i.test(name)) {
    return 'TURIN';
  }
  if (/EPYC (?:9\d\d4|8\d\d4)/i.test(name)) {
    return 'GENOA';
  }
  if (/EPYC 7\d\d3/i.test(name)) {
    return 'MILAN';
  }
  if (/EPYC 7\d\d2/i.test(name)) {
    return 'ROME';
  }
  if (/Ampere|Grace|Kunpeng|Graviton/i.test(name)) {
    return 'ARM';
  }
  return undefined;
}

/** The CPU socket of a processor, from its family and model number. */
export function socketOf(family: FamilyCode, processor: string): string {
  switch (family) {
    case 'TURIN':
      return 'SP5';
    case 'GENOA':
      return /EPYC 8\d\d4/i.test(processor) ? 'SP6' : 'SP5';
    case 'MILAN':
    case 'ROME':
      return 'SP3';
    case 'XEON6':
      return /Xeon 69\d\d/i.test(processor) ? 'LGA7529' : 'LGA4710';
    case 'XEON5':
    case 'XEON4':
      return 'LGA4677';
    case 'XEON3':
      return /Xeon \w+ 83\d\dH/i.test(processor) ? 'LGA4189-4' : 'LGA4189';
    case 'XEON2':
      return 'LGA3647';
    case 'ARM':
      if (/AmpereOne/i.test(processor)) {
        return 'LGA5964';
      }
      if (/Ampere/i.test(processor)) {
        return 'LGA4926';
      }
      if (/Grace/i.test(processor)) {
        return 'Grace module';
      }
      if (/Graviton/i.test(processor)) {
        return 'Graviton (AWS Nitro)';
      }
      return 'Arm BGA';
  }
}

/** `512 GB (16 x 32 GB 2Rx8 PC4-3200AA-R)` and its variants; undefined when it does not say. */
export function parseMemory(text: string): MemorySpec | undefined {
  const layout = /(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*GB\b(.*)$/i.exec(text);
  if (layout === null) {
    return undefined;
  }
  const dimms = Number(layout[1]);
  const dimmGb = Number(layout[2]);
  const rest = layout[3] ?? '';
  const module = /PC([45])L?-(\d{4,5})/i.exec(rest);
  if (module === null || dimms < 1 || dimmGb < 1) {
    return undefined;
  }
  const generation = module[1] === '5' ? 'DDR5' : 'DDR4';
  const organization = /(\d+)Rx(\d+)/i.exec(rest);
  const kind = /3DS/i.test(rest)
    ? '3DS RDIMM'
    : /PC[45]L?-\d+\w*-L\b|LRDIMM/i.test(rest)
      ? 'LRDIMM'
      : 'RDIMM';
  return {
    totalGb: dimms * dimmGb,
    dimms,
    dimmGb,
    generation,
    // PC4 modules are named by speed (PC4-3200), PC5 ones too (PC5-4800B).
    speed: Number(module[2]),
    kind,
    organization: organization === null ? '' : `${organization[1]}Rx${organization[2]}`,
  };
}

/** `2 x 960 GB SATA SSD, RAID 1` and its many variants; undefined for tmpfs or no count. */
export function parseStorage(text: string): DriveSpec | undefined {
  if (/tmpfs|ram ?disk/i.test(text)) {
    return undefined;
  }
  const count = /^\s*(\d+)\s*x\s/i.exec(text);
  const size = /(\d+(?:\.\d+)?)\s*(GB|TB)\b/i.exec(text);
  if (size === null) {
    return undefined;
  }
  const gb = Number(size[1]) * ((size[2] as string).toUpperCase() === 'TB' ? 1000 : 1);
  if (!(gb > 0)) {
    return undefined;
  }
  const rpm = /(\d+(?:\.\d+)?)\s*(K)?\s*RPM/i.exec(text);
  const media: DriveMedia = /HDD/i.test(text) || rpm !== null ? 'HDD' : 'SSD';
  const iface: DriveInterface = /NVMe|PCIe/i.test(text)
    ? 'NVMe'
    : /\bSAS\b/i.test(text)
      ? 'SAS'
      : 'SATA';
  const sizeGb = standardDriveSize(gb);
  const m2 = /M\.?2\b/i.test(text);
  const form: DriveSpec['form'] =
    media === 'HDD'
      ? sizeGb > 2400
        ? '3.5in'
        : '2.5in'
      : m2
        ? 'M.2'
        : iface === 'NVMe'
          ? 'U.2'
          : '2.5in';
  const spec: DriveSpec = {
    count: count === null ? 1 : Number(count[1]),
    sizeGb,
    media: media === 'HDD' && iface === 'NVMe' ? 'SSD' : media,
    interface: iface,
    form,
  };
  if (spec.media === 'HDD' && rpm !== null) {
    const value = Number(rpm[1]) * (rpm[2] === undefined ? 1 : 1000);
    return { ...spec, rpm: value };
  }
  return spec;
}

const VENDOR_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Hewlett Packard Enterprise|^HPE\b/i, 'HPE'],
  [/^Dell/i, 'Dell'],
  [/^Lenovo/i, 'Lenovo'],
  [/^Super ?Micro|^Supermicro/i, 'Supermicro'],
  [/^ASUSTeK|^ASUS/i, 'ASUS'],
  [/^Cisco/i, 'Cisco'],
  [/^Inspur/i, 'Inspur'],
  [/^IEIT/i, 'IEIT Systems'],
  [/^Fujitsu/i, 'Fujitsu'],
  [/H3C/i, 'H3C'],
  [/^xFusion/i, 'xFusion'],
  [/^Huawei/i, 'Huawei'],
  [/^GIGA-?BYTE|^Gigabyte/i, 'Gigabyte'],
  [/^ASRock/i, 'ASRock Rack'],
  [/^Quanta/i, 'QCT'],
  [/^Tyan/i, 'Tyan'],
  [/^Nettrix/i, 'Nettrix'],
  [/^Sugon/i, 'Sugon'],
  [/^Ampere/i, 'Ampere'],
  [/^NVIDIA/i, 'NVIDIA'],
  [/^Oracle/i, 'Oracle'],
  [/^Intel/i, 'Intel'],
  [/^AMD|^Advanced Micro Devices/i, 'AMD'],
  // One spelling per vendor: `FusionStor` and `Fusionstor` are the same company.
  [/^Fusion ?stor/i, 'Fusionstor'],
  [/^Epsylon/i, 'Epsylon'],
  [/^Atos/i, 'Atos'],
  [/^Bull\b/i, 'Bull'],
  [/^Eviden/i, 'Eviden'],
  [/^Fsas/i, 'Fsas Technologies'],
];

/** A short, stable vendor name: `Hewlett Packard Enterprise` → `HPE`. */
export function vendorName(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  for (const [pattern, name] of VENDOR_NAMES) {
    if (pattern.test(text)) {
      return name;
    }
  }
  const short = text
    .replace(
      /[,\s]+(?:Co\.?,? ?Ltd\.?|Ltda\.?|Ltd\.?|Inc\.?|Corporation|Corp\.?|LLC|GmbH|Limited|SAS|S\.A\.S\.|Sp\. z o\.o\.|IT Sp\.|Technologies|Technology|Tecnologia|Electronics|Computer|Systems|an Atos)(?=[\s,.]|$).*$/i,
      '',
    )
    .trim();
  return short === '' ? text : short;
}

/**
 * The system name without the vendor it repeats, the CPU in brackets or tacked on the end,
 * and the clock speed some vendors append: `ASUS RS720A-E11(KMPA-U16) Server System 2.80 GHz,`
 * → `RS720A-E11(KMPA-U16)`.
 */
export function modelName(system: string, vendor = ''): string {
  let name = system.replace(/\s+/g, ' ').trim();
  for (;;) {
    const before = name;
    const wrapped = /^\(\s*([^()]*?)\s*\)$/.exec(name);
    if (wrapped !== null) {
      name = wrapped[1] as string;
    }
    // A bracket that names the CPU or clock, closed or not, ends the model name.
    const bracket = /\s*\((?=[^)]*(?:AMD|EPYC|Intel|Xeon|Ampere|Kunpeng|Grace|GHz)).*$/i.exec(name);
    if (bracket !== null && bracket.index > 0) {
      name = name.slice(0, bracket.index);
    }
    name = name
      .replace(/\s+(?:AMD EPYC|Intel(?:\(R\))? Xeon|Ampere|NVIDIA Grace)\b.*$/i, '')
      .replace(/\s*\d+(?:\.\d+)?\s*GHz\b.*$/i, '')
      .replace(/\s+Server System$/i, '')
      .replace(/[\s,;]+$/, '')
      .trim();
    if (vendor !== '' && name.toLowerCase().startsWith(`${vendor.toLowerCase()} `)) {
      name = name.slice(vendor.length + 1).trim();
    }
    if (name === before) {
      return name;
    }
  }
}

function publishedMonth(text: string): string {
  const match = /^([A-Za-z]{3})-(\d{4})$/.exec(text.trim());
  if (match === null) {
    return '';
  }
  const months = 'JanFebMarAprMayJunJulAugSepOctNovDec';
  const month = months.indexOf(match[1] as string) / 3 + 1;
  return month < 1 ? '' : `${match[2]}-${String(month).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// SPEC CPU2017

export interface SpecCandidate {
  readonly family: FamilyCode;
  readonly vendor: string;
  readonly model: string;
  readonly cpu: CpuSpec;
  readonly memory: MemorySpec;
  readonly bootDrives: DriveSpec | null;
  readonly published: string;
  readonly reference: string;
}

export interface SpecParseResult {
  readonly rows: number;
  readonly candidates: readonly SpecCandidate[];
}

/**
 * Reads the SPEC CPU2017 result dump (CSV, one result per line) into one candidate per
 * distinct vendor, model, processor and socket count, keeping its latest published result.
 * Results without a parsable memory layout are skipped.
 */
export function parseSpecResults(text: string): SpecParseResult {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  const [header, ...rows] = lines;
  const columns = parseCsvLine(header ?? '').map((column) => column.trim());
  const column = (name: string): number => {
    const index = columns.indexOf(name);
    if (index === -1) {
      throw new Error(`SPEC results: column "${name}" is missing`);
    }
    return index;
  };
  const at = {
    vendor: column('Hardware Vendor'),
    system: column('System'),
    cores: column('# Cores'),
    chips: column('# Chips'),
    processor: column('Processor'),
    mhz: column('Processor MHz'),
    memory: column('Memory'),
    storage: column('Storage'),
    published: column('Published'),
    disclosure: column('Disclosure'),
  };

  const best = new Map<string, SpecCandidate>();
  for (const row of rows) {
    let fields: string[];
    try {
      fields = parseCsvLine(row);
    } catch {
      continue;
    }
    const field = (index: number): string => (fields[index] ?? '').replace(/\s+/g, ' ').trim();
    const processor = field(at.processor);
    const family = classifyProcessor(processor);
    const memory = parseMemory(field(at.memory));
    const chips = Number(field(at.chips));
    const cores = Number(field(at.cores));
    if (family === undefined || memory === undefined || !(chips >= 1) || !(cores >= chips)) {
      continue;
    }
    const vendor = vendorName(field(at.vendor));
    const model = modelName(field(at.system), vendor);
    // vSMP results join several servers into one virtual system: not a server type.
    if (/\bvSMP\b/i.test(field(at.system))) {
      continue;
    }
    const href = /HREF="([^"]+\.html)"/i.exec(fields[at.disclosure] ?? '');
    const candidate: SpecCandidate = {
      family,
      vendor,
      model: model === '' ? field(at.system) : model,
      cpu: {
        name: processor,
        chips,
        coresPerChip: Math.round(cores / chips),
        mhz: Number(field(at.mhz)) || 0,
        socket: socketOf(family, processor),
      },
      memory,
      bootDrives: parseStorage(field(at.storage)) ?? null,
      published: publishedMonth(field(at.published)),
      reference: href === null ? '' : `https://www.spec.org${href[1]}`,
    };
    const key = `${family}|${vendor}|${candidate.model}|${processor}|${chips}`.toLowerCase();
    const current = best.get(key);
    if (current === undefined || preferCandidate(candidate, current)) {
      best.set(key, candidate);
    }
  }
  return { rows: rows.length, candidates: [...best.values()] };
}

/** Newer results first; a result that names its drives beats one that ran from tmpfs. */
function preferCandidate(next: SpecCandidate, current: SpecCandidate): boolean {
  if (next.published !== current.published) {
    return next.published > current.published;
  }
  if ((next.bootDrives === null) !== (current.bootDrives === null)) {
    return next.bootDrives !== null;
  }
  return next.reference > current.reference;
}

// ---------------------------------------------------------------------------------------------
// AWS EC2 bare metal

/** The fields of `aws ec2 describe-instance-types` this catalog reads. */
export interface Ec2InstanceType {
  readonly InstanceType: string;
  readonly BareMetal?: boolean;
  readonly VCpuInfo?: { readonly DefaultCores?: number; readonly DefaultVCpus?: number };
  readonly MemoryInfo?: { readonly SizeInMiB?: number };
  readonly ProcessorInfo?: {
    readonly SupportedArchitectures?: readonly string[];
    readonly SustainedClockSpeedInGhz?: number;
  };
  readonly InstanceStorageInfo?: {
    readonly Disks?: ReadonlyArray<{
      readonly SizeInGB: number;
      readonly Count: number;
      readonly Type: string;
    }>;
  };
  readonly NetworkInfo?: { readonly NetworkPerformance?: string };
  readonly GpuInfo?: unknown;
  readonly FpgaInfo?: unknown;
  readonly InferenceAcceleratorInfo?: unknown;
  readonly NeuronInfo?: unknown;
  readonly MediaAcceleratorInfo?: unknown;
}

export interface AwsMetal {
  readonly instanceType: string;
  readonly family: FamilyCode;
  readonly cores: number;
  readonly memoryGb: number;
  readonly ghz: number;
  readonly profile: AwsProfile;
}

/** Intel instance classes whose generation digit does not match the Xeon generation. */
const INTEL_EXCEPTIONS: Readonly<Record<string, FamilyCode | null>> = {
  i3en: 'XEON2',
  x2iezn: 'XEON2',
  i4i: 'XEON3',
  x2idn: 'XEON3',
  x2iedn: 'XEON3',
  i7i: 'XEON5',
  i7ie: 'XEON5',
  // Skylake (1st gen Xeon Scalable) is not in the catalog.
  z1d: null,
  c5n: null,
};

/** The CPU family of a bare-metal instance type, from AWS's naming: `m8gd.metal-48xl`. */
export function classifyInstanceType(instanceType: string): FamilyCode | undefined {
  const match = /^([a-z]+)(\d+)([a-z-]*)\.metal/.exec(instanceType);
  if (match === null || match[1] === 'mac') {
    return undefined;
  }
  const generation = Number(match[2]);
  const attributes = match[3] ?? '';
  const instanceClass = `${match[1]}${match[2]}${attributes}`;
  if (attributes.includes('g')) {
    return 'ARM';
  }
  if (attributes.includes('a')) {
    return ({ 8: 'TURIN', 7: 'GENOA', 6: 'MILAN', 5: 'ROME' } as Record<number, FamilyCode>)[
      generation
    ];
  }
  if (instanceClass in INTEL_EXCEPTIONS) {
    return INTEL_EXCEPTIONS[instanceClass] ?? undefined;
  }
  return ({ 5: 'XEON2', 6: 'XEON3', 7: 'XEON4', 8: 'XEON6' } as Record<number, FamilyCode>)[
    generation
  ];
}

function networkGbps(text: string): number {
  const match = /(\d+(?:\.\d+)?)\s*Gigabit/i.exec(text);
  return match === null ? 10 : Number(match[1]);
}

/** Bare-metal instance types with their family and drive profile; accelerators and Macs are left out. */
export function parseAwsMetal(types: readonly Ec2InstanceType[]): AwsMetal[] {
  const metal: AwsMetal[] = [];
  for (const type of types) {
    const accelerated =
      type.GpuInfo !== undefined ||
      type.FpgaInfo !== undefined ||
      type.InferenceAcceleratorInfo !== undefined ||
      type.NeuronInfo !== undefined ||
      type.MediaAcceleratorInfo !== undefined;
    const family = classifyInstanceType(type.InstanceType);
    if (type.BareMetal !== true || accelerated || family === undefined) {
      continue;
    }
    const disk = type.InstanceStorageInfo?.Disks?.[0];
    metal.push({
      instanceType: type.InstanceType,
      family,
      cores: type.VCpuInfo?.DefaultCores ?? 0,
      memoryGb: Math.round((type.MemoryInfo?.SizeInMiB ?? 0) / 1024),
      ghz: type.ProcessorInfo?.SustainedClockSpeedInGhz ?? 0,
      profile: {
        instanceType: type.InstanceType,
        dataDrives:
          disk === undefined
            ? null
            : {
                count: disk.Count,
                sizeGb: standardDriveSize(disk.SizeInGB),
                media: disk.Type === 'hdd' ? 'HDD' : 'SSD',
                interface: disk.Type === 'hdd' ? 'SATA' : 'NVMe',
                form: disk.Type === 'hdd' ? '3.5in' : 'U.2',
              },
        networkGbps: networkGbps(type.NetworkInfo?.NetworkPerformance ?? ''),
      },
    });
  }
  return metal.sort((a, b) => (a.instanceType < b.instanceType ? -1 : 1));
}

/** Graviton generation of an Arm instance class: `m8gd` → 4. */
function gravitonGeneration(instanceType: string): number {
  const generation = Number(/^[a-z]+(\d+)/.exec(instanceType)?.[1] ?? 6);
  return Math.max(2, generation - 4);
}

/** Cores per chip, memory channels per chip and DDR speed of each Graviton generation. */
const GRAVITON: Readonly<
  Record<number, { cores: number; channels: number; generation: 'DDR4' | 'DDR5'; speed: number }>
> = {
  2: { cores: 64, channels: 8, generation: 'DDR4', speed: 3200 },
  3: { cores: 64, channels: 8, generation: 'DDR5', speed: 4800 },
  4: { cores: 96, channels: 12, generation: 'DDR5', speed: 5600 },
  5: { cores: 192, channels: 12, generation: 'DDR5', speed: 6400 },
};

/** A server type made from a Graviton bare-metal instance; its DIMM layout is derived. */
export function gravitonServer(metal: AwsMetal): Omit<CatalogServer, 'code'> {
  const generation = gravitonGeneration(metal.instanceType);
  const spec = GRAVITON[generation] ?? (GRAVITON[4] as (typeof GRAVITON)[number]);
  const chips = Math.max(1, Math.round(metal.cores / spec.cores));
  const dimms = spec.channels * chips;
  const dimmGb = standardDimmSize(metal.memoryGb / dimms);
  return {
    family: 'ARM',
    vendor: 'AWS',
    model: `Nitro ${metal.instanceType}`,
    source: 'aws',
    reference: `https://aws.amazon.com/ec2/instance-types/#${metal.instanceType.split('.')[0]}`,
    published: '',
    cpu: {
      name: `AWS Graviton${generation}`,
      chips,
      coresPerChip: Math.round(metal.cores / chips),
      mhz: Math.round(metal.ghz * 1000),
      socket: socketOf('ARM', 'Graviton'),
    },
    memory: {
      totalGb: dimms * dimmGb,
      dimms,
      dimmGb,
      generation: spec.generation,
      speed: spec.speed,
      kind: 'RDIMM',
      organization: '',
    },
    memoryDerived: true,
    bootDrives: null,
    aws: metal.profile,
  };
}

// ---------------------------------------------------------------------------------------------
// Selection

/** Round robin over vendors, so no single vendor fills a family; new CPUs before repeats. */
export function selectFamily(candidates: readonly SpecCandidate[], count: number): SpecCandidate[] {
  const byVendor = new Map<string, SpecCandidate[]>();
  for (const candidate of candidates) {
    const list = byVendor.get(candidate.vendor) ?? [];
    list.push(candidate);
    byVendor.set(candidate.vendor, list);
  }
  for (const list of byVendor.values()) {
    list.sort(
      (a, b) =>
        b.published.localeCompare(a.published) ||
        a.model.localeCompare(b.model) ||
        a.cpu.name.localeCompare(b.cpu.name) ||
        a.cpu.chips - b.cpu.chips,
    );
  }
  const vendors = [...byVendor.keys()].sort(
    (a, b) => (byVendor.get(b)?.length ?? 0) - (byVendor.get(a)?.length ?? 0) || a.localeCompare(b),
  );
  const chosen: SpecCandidate[] = [];
  const cpus = new Set<string>();
  const models = new Set<string>();
  while (chosen.length < count) {
    let progressed = false;
    for (const vendor of vendors) {
      if (chosen.length >= count) {
        break;
      }
      const list = byVendor.get(vendor) ?? [];
      if (list.length === 0) {
        continue;
      }
      const fresh = (c: SpecCandidate) => !cpus.has(c.cpu.name) && !models.has(c.model);
      const newCpu = (c: SpecCandidate) => !cpus.has(c.cpu.name);
      let index = list.findIndex(fresh);
      if (index === -1) {
        index = list.findIndex(newCpu);
      }
      if (index === -1) {
        index = 0;
      }
      const [pick] = list.splice(index, 1);
      if (pick !== undefined) {
        chosen.push(pick);
        cpus.add(pick.cpu.name);
        models.add(pick.model);
        progressed = true;
      }
    }
    if (!progressed) {
      break;
    }
  }
  return chosen;
}

/** A stable pick from a list, keyed by a label, so adding one server never reshuffles others. */
export function pickFor<T>(label: string, options: readonly T[]): T | undefined {
  if (options.length === 0) {
    return undefined;
  }
  return options[hashString(label) % options.length];
}

/** Graviton bare-metal types, newest generation first, taking one of each generation in turn. */
export function gravitonByGeneration(metal: readonly AwsMetal[]): AwsMetal[] {
  const byGeneration = new Map<number, AwsMetal[]>();
  for (const type of metal) {
    if (type.family !== 'ARM') {
      continue;
    }
    const generation = gravitonGeneration(type.instanceType);
    const list = byGeneration.get(generation) ?? [];
    list.push(type);
    byGeneration.set(generation, list);
  }
  const generations = [...byGeneration.keys()].sort((a, b) => b - a);
  for (const list of byGeneration.values()) {
    list.sort((a, b) => a.instanceType.localeCompare(b.instanceType));
  }
  const total = [...byGeneration.values()].reduce((sum, list) => sum + list.length, 0);
  const ordered: AwsMetal[] = [];
  for (let round = 0; ordered.length < total; round += 1) {
    for (const generation of generations) {
      const type = byGeneration.get(generation)?.[round];
      if (type !== undefined) {
        ordered.push(type);
      }
    }
  }
  return ordered;
}

/**
 * Builds the catalog: 20 SPEC systems per family, each matched to a bare-metal AWS type of the
 * same family for its data drives and network; the Arm family, which has few SPEC results, is
 * topped up with Graviton bare-metal types.
 */
export function buildCatalog(
  specText: string,
  awsTypes: readonly Ec2InstanceType[],
): HardwareCatalog {
  const spec = parseSpecResults(specText);
  const metal = parseAwsMetal(awsTypes);
  const servers: CatalogServer[] = [];
  for (const family of FAMILIES) {
    const picks = selectFamily(
      spec.candidates.filter((candidate) => candidate.family === family.code),
      SERVERS_PER_FAMILY,
    );
    const profiles = metal.filter((m) => m.family === family.code).map((m) => m.profile);
    const members: Array<Omit<CatalogServer, 'code'>> = picks.map((pick) => ({
      family: family.code,
      vendor: pick.vendor,
      model: pick.model,
      source: 'spec',
      reference: pick.reference,
      published: pick.published,
      cpu: pick.cpu,
      memory: pick.memory,
      memoryDerived: false,
      bootDrives: pick.bootDrives,
      aws:
        pickFor(`${pick.vendor}|${pick.model}|${pick.cpu.name}|${pick.cpu.chips}`, profiles) ??
        null,
    }));
    if (family.code === 'ARM') {
      for (const type of gravitonByGeneration(metal)) {
        if (members.length >= SERVERS_PER_FAMILY) {
          break;
        }
        members.push(gravitonServer(type));
      }
    }
    if (members.length < SERVERS_PER_FAMILY) {
      throw new Error(
        `family ${family.code}: only ${members.length} server types found, ${SERVERS_PER_FAMILY} are needed`,
      );
    }
    members.forEach((member, index) => {
      servers.push({ code: `SRV-${family.code}-${String(index + 1).padStart(2, '0')}`, ...member });
    });
  }
  return {
    format: 1,
    sources: {
      spec: { url: SPEC_RESULTS_URL, rows: spec.rows, usable: spec.candidates.length },
      aws: { instanceTypes: awsTypes.length, usable: metal.length },
    },
    families: FAMILIES.map((family) => ({ code: family.code, name: family.name })),
    servers,
  };
}
