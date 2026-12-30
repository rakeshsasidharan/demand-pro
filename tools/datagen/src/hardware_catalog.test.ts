import { describe, expect, it } from 'vitest';
import { csvRow } from './csv';
import {
  buildCatalog,
  classifyInstanceType,
  classifyProcessor,
  FAMILIES,
  gravitonByGeneration,
  gravitonServer,
  modelName,
  parseAwsMetal,
  parseMemory,
  parseSpecResults,
  parseStorage,
  selectFamily,
  SERVERS_PER_FAMILY,
  socketOf,
  standardDriveSize,
  vendorName,
  type Ec2InstanceType,
  type SpecCandidate,
} from './hardware_catalog';

const HEADER = [
  'Benchmark',
  'Hardware Vendor\t',
  'System',
  '# Cores',
  '# Chips',
  'Processor',
  'Processor MHz',
  'Memory',
  'Storage',
  'Published',
  'Disclosure',
];

interface Row {
  vendor?: string;
  system: string;
  cores: number;
  chips: number;
  processor: string;
  memory?: string;
  storage?: string;
  published?: string;
  id?: string;
}

function specCsv(rows: readonly Row[]): string {
  const lines = rows.map((row, index) =>
    csvRow([
      'CINT2017rate',
      row.vendor ?? 'Dell Inc.',
      row.system,
      row.cores,
      row.chips,
      row.processor,
      2400,
      row.memory ?? '512 GB (16 x 32 GB 2Rx8 PC4-3200AA-R)',
      row.storage ?? '1 x 960 GB SATA SSD',
      row.published ?? 'Nov-2024',
      `<A HREF="/cpu2017/results/res2024q4/cpu2017-${row.id ?? String(index)}.html">HTML</A>`,
    ]),
  );
  // The SPEC dump uses CRLF line endings.
  return [csvRow(HEADER), ...lines].join('\r\n');
}

function metal(
  instanceType: string,
  options: {
    cores?: number;
    mib?: number;
    disks?: Array<{ SizeInGB: number; Count: number }>;
    gpu?: boolean;
  } = {},
): Ec2InstanceType {
  return {
    InstanceType: instanceType,
    BareMetal: true,
    VCpuInfo: { DefaultCores: options.cores ?? 96 },
    MemoryInfo: { SizeInMiB: options.mib ?? 393216 },
    ProcessorInfo: { SustainedClockSpeedInGhz: 2.8 },
    ...(options.disks === undefined
      ? {}
      : {
          InstanceStorageInfo: {
            Disks: options.disks.map((disk) => ({ ...disk, Type: 'ssd' })),
          },
        }),
    NetworkInfo: { NetworkPerformance: '75 Gigabit' },
    ...(options.gpu === true ? { GpuInfo: { Gpus: [] } } : {}),
  };
}

describe('classifyProcessor', () => {
  it.each([
    ['Intel Xeon Platinum 8280', 'XEON2'],
    ['Intel Xeon Gold 6338N', 'XEON3'],
    ['Intel Xeon Platinum 8480+', 'XEON4'],
    ['Intel Xeon Silver 4510', 'XEON5'],
    ['Intel Xeon 6980P', 'XEON6'],
    ['AMD EPYC 9965', 'TURIN'],
    ['AMD EPYC 9654', 'GENOA'],
    ['AMD EPYC 8534P', 'GENOA'],
    ['AMD EPYC 7763', 'MILAN'],
    ['AMD EPYC 7742', 'ROME'],
    ['Ampere Altra Q80-30', 'ARM'],
    ['NVIDIA Grace CPU Superchip', 'ARM'],
  ])('%s is %s', (processor, family) => {
    expect(classifyProcessor(processor)).toBe(family);
  });

  it.each(['Intel Xeon Gold 6148', 'AMD EPYC 7601', 'AMD EPYC 4545P', 'Intel Core i9-13900K'])(
    'leaves %s out of the catalog',
    (processor) => {
      expect(classifyProcessor(processor)).toBeUndefined();
    },
  );
});

describe('socketOf', () => {
  it('names the socket of each platform', () => {
    expect(socketOf('TURIN', 'AMD EPYC 9555')).toBe('SP5');
    expect(socketOf('GENOA', 'AMD EPYC 8534P')).toBe('SP6');
    expect(socketOf('ROME', 'AMD EPYC 7742')).toBe('SP3');
    expect(socketOf('XEON6', 'Intel Xeon 6980P')).toBe('LGA7529');
    expect(socketOf('XEON6', 'Intel Xeon 6787P')).toBe('LGA4710');
    expect(socketOf('XEON3', 'Intel Xeon Platinum 8380HL')).toBe('LGA4189-4');
    expect(socketOf('XEON2', 'Intel Xeon Gold 6252')).toBe('LGA3647');
    expect(socketOf('ARM', 'AmpereOne A192-32X')).toBe('LGA5964');
  });
});

describe('parseMemory', () => {
  it('reads the DIMM layout of a result', () => {
    expect(parseMemory('512 GB (16 x 32 GB 2Rx8 PC4-3200AA-R)')).toEqual({
      totalGb: 512,
      dimms: 16,
      dimmGb: 32,
      generation: 'DDR4',
      speed: 3200,
      kind: 'RDIMM',
      organization: '2Rx8',
    });
    expect(parseMemory('1536 GB (24 x 64 GB 2Rx4 PC5-6400B-R)')).toMatchObject({
      dimms: 24,
      dimmGb: 64,
      generation: 'DDR5',
      speed: 6400,
    });
  });

  it('recognises load-reduced and 3DS modules', () => {
    expect(parseMemory('2 TB (16 x 128 GB 4Rx4 PC4-3200AA-L)')?.kind).toBe('LRDIMM');
    expect(parseMemory('4 TB (16 x 256 GB 8Rx4 PC5-5600B-R, 3DS)')?.kind).toBe('3DS RDIMM');
  });

  it('gives up on results that do not say how the memory is built', () => {
    expect(parseMemory('512 GB')).toBeUndefined();
    expect(parseMemory('256 GB (8 x 32 GB)')).toBeUndefined();
  });
});

describe('parseStorage', () => {
  it('reads count, size, media and interface', () => {
    expect(parseStorage('2 x 960 GB SATA SSD, RAID 1')).toEqual({
      count: 2,
      sizeGb: 960,
      media: 'SSD',
      interface: 'SATA',
      form: '2.5in',
    });
    expect(parseStorage('1 x 3.84 TB NVMe SSD')).toMatchObject({
      sizeGb: 3840,
      interface: 'NVMe',
      form: 'U.2',
    });
    expect(parseStorage('1 x 465.8 GB NVMe M.2')).toMatchObject({ sizeGb: 480, form: 'M.2' });
    expect(parseStorage('1 x 1.2 TB SAS HDD 10K RPM')).toEqual({
      count: 1,
      sizeGb: 1200,
      media: 'HDD',
      interface: 'SAS',
      form: '2.5in',
      rpm: 10000,
    });
  });

  it('counts one drive when the result names no count', () => {
    expect(parseStorage('960 GB SATA SSD')?.count).toBe(1);
  });

  it('ignores runs from memory', () => {
    expect(parseStorage('200 GB on tmpfs')).toBeUndefined();
    expect(parseStorage('none')).toBeUndefined();
  });

  it('rounds odd sizes to the capacity drives are sold in', () => {
    expect(standardDriveSize(3750)).toBe(3840);
    expect(standardDriveSize(3800)).toBe(3840);
    expect(standardDriveSize(7500)).toBe(7680);
    expect(standardDriveSize(1900)).toBe(1920);
  });
});

describe('vendorName and modelName', () => {
  it('shortens vendor names to one spelling', () => {
    expect(vendorName('Hewlett Packard Enterprise')).toBe('HPE');
    expect(vendorName('Dell Inc.')).toBe('Dell');
    expect(vendorName('Lenovo Global Technology')).toBe('Lenovo');
    expect(vendorName('FusionStor')).toBe(vendorName('Fusionstor'));
    expect(vendorName('Daten Tecnologia Ltda.')).toBe('Daten');
    expect(vendorName('Format sp. z o.o.')).toBe('Format');
  });

  it('strips the CPU, the clock and the repeated vendor from the system name', () => {
    expect(modelName('PowerEdge R7725 (AMD EPYC 9555, 3.20 GHz)', 'Dell')).toBe('PowerEdge R7725');
    expect(modelName('ASUS RS720A-E11(KMPA-U16) Server System 2.80 GHz,', 'ASUS')).toBe(
      'RS720A-E11(KMPA-U16)',
    );
    expect(modelName('( Tyrone Camarero MDA200A3N-212) (2.25 GHz, AMD EPYC 9965)', 'Tyrone')).toBe(
      'Camarero MDA200A3N-212',
    );
    expect(modelName('UCS C245 M6 (AMD EPYC 7282 16-core) Processor)', 'Cisco')).toBe(
      'UCS C245 M6',
    );
    expect(modelName('1U4LW-B650/2L2T AMD EPYC 4245P')).toBe('1U4LW-B650/2L2T');
    expect(modelName('TaiShan 200 Server (Model 2280)', 'Huawei')).toBe(
      'TaiShan 200 Server (Model 2280)',
    );
  });
});

describe('parseSpecResults', () => {
  it('keeps the latest result of each system and skips the unusable ones', () => {
    const text = specCsv([
      {
        system: 'PowerEdge R7625 (AMD EPYC 9654)',
        cores: 192,
        chips: 2,
        processor: 'AMD EPYC 9654',
        published: 'Jan-2024',
        id: 'old',
      },
      {
        system: 'PowerEdge R7625 (AMD EPYC 9654)',
        cores: 192,
        chips: 2,
        processor: 'AMD EPYC 9654',
        published: 'Mar-2025',
        id: 'new',
      },
      { system: 'PowerEdge R7625', cores: 96, chips: 1, processor: 'AMD EPYC 9654' },
      { system: 'Old box', cores: 28, chips: 2, processor: 'Intel Xeon Gold 6148' },
      { system: 'No layout', cores: 64, chips: 2, processor: 'AMD EPYC 7763', memory: '512 GB' },
      { system: 'vSMP ServerONE', cores: 256, chips: 4, processor: 'AMD EPYC 7702' },
    ]);
    const { rows, candidates } = parseSpecResults(text);
    expect(rows).toBe(6);
    expect(candidates).toHaveLength(2);
    const twoSocket = candidates.find((c) => c.cpu.chips === 2);
    expect(twoSocket).toMatchObject({
      family: 'GENOA',
      vendor: 'Dell',
      model: 'PowerEdge R7625',
      published: '2025-03',
      reference: 'https://www.spec.org/cpu2017/results/res2024q4/cpu2017-new.html',
      cpu: { name: 'AMD EPYC 9654', chips: 2, coresPerChip: 96, socket: 'SP5' },
      bootDrives: { count: 1, sizeGb: 960 },
    });
  });

  it('fails on a dump without the columns it needs', () => {
    expect(() => parseSpecResults('Benchmark,System\r\nx,y')).toThrow(/Hardware Vendor/);
  });
});

describe('AWS bare metal', () => {
  it.each([
    ['m8a.metal-48xl', 'TURIN'],
    ['m7a.metal-48xl', 'GENOA'],
    ['c6a.metal', 'MILAN'],
    ['m8id.metal-96xl', 'XEON6'],
    ['i7ie.metal-48xl', 'XEON5'],
    ['m7i.metal-48xl', 'XEON4'],
    ['i4i.metal', 'XEON3'],
    ['r6id.metal', 'XEON3'],
    ['m5d.metal', 'XEON2'],
    ['i3en.metal', 'XEON2'],
    ['m8gd.metal-48xl', 'ARM'],
    ['x2gd.metal', 'ARM'],
  ])('%s is %s', (type, family) => {
    expect(classifyInstanceType(type)).toBe(family);
  });

  it.each(['mac2-m2.metal', 'z1d.metal', 'c5n.metal', 'm8g.48xlarge'])('%s is left out', (type) => {
    expect(classifyInstanceType(type)).toBeUndefined();
  });

  it('reads the drive and network profile and drops accelerated types', () => {
    const parsed = parseAwsMetal([
      metal('m8id.metal-48xl', { disks: [{ SizeInGB: 3800, Count: 3 }] }),
      metal('m8i.metal-48xl'),
      metal('g4dn.metal', { gpu: true }),
      { ...metal('m8a.metal-48xl'), BareMetal: false },
    ]);
    expect(parsed.map((m) => m.instanceType)).toEqual(['m8i.metal-48xl', 'm8id.metal-48xl']);
    expect(parsed[1]?.profile).toEqual({
      instanceType: 'm8id.metal-48xl',
      dataDrives: { count: 3, sizeGb: 3840, media: 'SSD', interface: 'NVMe', form: 'U.2' },
      networkGbps: 75,
    });
  });

  it('builds a Graviton server type with a derived DIMM layout', () => {
    const [graviton4] = parseAwsMetal([metal('m8g.metal-48xl', { cores: 192, mib: 786432 })]);
    const server = gravitonServer(graviton4 as NonNullable<typeof graviton4>);
    expect(server).toMatchObject({
      family: 'ARM',
      vendor: 'AWS',
      source: 'aws',
      memoryDerived: true,
      cpu: { name: 'AWS Graviton4', chips: 2, coresPerChip: 96 },
      memory: { dimms: 24, dimmGb: 32, totalGb: 768, generation: 'DDR5' },
    });
  });

  it('takes one Graviton generation after another', () => {
    const order = gravitonByGeneration(
      parseAwsMetal([
        metal('m6g.metal'),
        metal('c6g.metal'),
        metal('m7g.metal'),
        metal('m8g.metal-24xl'),
        metal('c8g.metal-24xl'),
      ]),
    ).map((m) => m.instanceType);
    expect(order).toEqual([
      'c8g.metal-24xl',
      'm7g.metal',
      'c6g.metal',
      'm8g.metal-24xl',
      'm6g.metal',
    ]);
  });
});

function candidate(
  vendor: string,
  model: string,
  cpu: string,
  published = '2025-01',
): SpecCandidate {
  return {
    family: 'TURIN',
    vendor,
    model,
    cpu: { name: cpu, chips: 2, coresPerChip: 64, mhz: 2400, socket: 'SP5' },
    memory: parseMemory('768 GB (24 x 32 GB 2Rx8 PC5-6400B-R)') as NonNullable<
      ReturnType<typeof parseMemory>
    >,
    bootDrives: null,
    published,
    reference: '',
  };
}

describe('selectFamily', () => {
  it('rotates through vendors and prefers CPUs and models not picked yet', () => {
    const picks = selectFamily(
      [
        candidate('Dell', 'R7725', 'AMD EPYC 9555', '2025-06'),
        candidate('Dell', 'R7725', 'AMD EPYC 9655', '2025-05'),
        candidate('Dell', 'R6725', 'AMD EPYC 9755', '2025-04'),
        candidate('HPE', 'DL385', 'AMD EPYC 9555', '2025-06'),
        candidate('HPE', 'DL365', 'AMD EPYC 9965', '2025-03'),
        candidate('Lenovo', 'SR665', 'AMD EPYC 9175F', '2025-02'),
      ],
      4,
    );
    expect(picks.map((p) => `${p.vendor} ${p.model} ${p.cpu.name}`)).toEqual([
      'Dell R7725 AMD EPYC 9555',
      'HPE DL365 AMD EPYC 9965',
      'Lenovo SR665 AMD EPYC 9175F',
      'Dell R6725 AMD EPYC 9755',
    ]);
  });

  it('returns what there is when a family has fewer candidates', () => {
    expect(selectFamily([candidate('Dell', 'R7725', 'AMD EPYC 9555')], 20)).toHaveLength(1);
  });
});

describe('buildCatalog', () => {
  const PROCESSORS: Record<string, string> = {
    TURIN: 'AMD EPYC 9##5',
    GENOA: 'AMD EPYC 9##4',
    MILAN: 'AMD EPYC 7##3',
    ROME: 'AMD EPYC 7##2',
    XEON6: 'Intel Xeon 67##P',
    XEON5: 'Intel Xeon Gold 65##',
    XEON4: 'Intel Xeon Gold 64##',
    XEON3: 'Intel Xeon Gold 63##',
    XEON2: 'Intel Xeon Gold 62##',
    ARM: 'Ampere Altra Q##-30',
  };
  const rows: Row[] = FAMILIES.flatMap((family) =>
    Array.from({ length: family.code === 'ARM' ? 3 : SERVERS_PER_FAMILY + 2 }, (_, index) => ({
      vendor: ['Dell Inc.', 'Hewlett Packard Enterprise', 'Lenovo Global Technology'][index % 3],
      system: `${family.code} Server ${index}`,
      cores: 64,
      chips: 2,
      processor: (PROCESSORS[family.code] as string).replace('##', String(10 + index)),
    })),
  );
  const aws = [
    metal('m8a.metal-48xl'),
    metal('m8id.metal-48xl', { disks: [{ SizeInGB: 3800, Count: 3 }] }),
    ...Array.from({ length: 20 }, (_, index) =>
      metal(`m${6 + (index % 4)}g${index >= 4 ? 'd' : ''}.metal-${index}xl`, { cores: 64 }),
    ),
  ];

  it('picks 20 server types per family and tops Arm up with Graviton', () => {
    const catalog = buildCatalog(specCsv(rows), aws);
    expect(catalog.servers).toHaveLength(FAMILIES.length * SERVERS_PER_FAMILY);
    for (const family of FAMILIES) {
      expect(catalog.servers.filter((s) => s.family === family.code)).toHaveLength(
        SERVERS_PER_FAMILY,
      );
    }
    const arm = catalog.servers.filter((s) => s.family === 'ARM');
    expect(arm.filter((s) => s.source === 'spec')).toHaveLength(3);
    expect(arm.filter((s) => s.source === 'aws')).toHaveLength(SERVERS_PER_FAMILY - 3);
    expect(catalog.servers[0]?.code).toBe('SRV-TURIN-01');
    expect(new Set(catalog.servers.map((s) => s.code)).size).toBe(catalog.servers.length);
  });

  it('matches every server to an AWS profile of its own family, where there is one', () => {
    const catalog = buildCatalog(specCsv(rows), aws);
    for (const server of catalog.servers.filter((s) => s.family === 'XEON6')) {
      expect(server.aws?.instanceType).toBe('m8id.metal-48xl');
      expect(server.aws?.dataDrives).toMatchObject({ count: 3, sizeGb: 3840 });
    }
    expect(catalog.servers.filter((s) => s.family === 'ROME').every((s) => s.aws === null)).toBe(
      true,
    );
  });

  it('is deterministic', () => {
    expect(buildCatalog(specCsv(rows), aws)).toEqual(buildCatalog(specCsv(rows), aws));
  });

  it('fails when a family cannot be filled', () => {
    expect(() => buildCatalog(specCsv(rows.slice(3)), aws)).toThrow(/TURIN: only 19/);
  });
});
