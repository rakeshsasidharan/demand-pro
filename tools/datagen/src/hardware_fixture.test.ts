import { describe, expect, it } from 'vitest';
import { parseCsvLine } from './csv';
import { FILES } from './formats';
import { FAMILIES, type CatalogServer, type HardwareCatalog } from './hardware_catalog';
import {
  billOfMaterials,
  buildHardwareFixture,
  DATA_CENTERS,
  deploymentsOf,
  estimatedWatts,
  HARDWARE_SEED,
  networkCards,
  powerSupplies,
  rackUnits,
} from './hardware_fixture';
import { MemorySink } from './sink';
import { MemoryReader, validateFixture } from './validate';

const ddr5 = {
  totalGb: 768,
  dimms: 24,
  dimmGb: 32,
  generation: 'DDR5',
  speed: 6400,
  kind: 'RDIMM',
  organization: '2Rx8',
} as const;

function server(overrides: Partial<CatalogServer> & Pick<CatalogServer, 'code'>): CatalogServer {
  return {
    family: 'TURIN',
    vendor: 'Dell',
    model: 'PowerEdge R7725',
    source: 'spec',
    reference: 'https://www.spec.org/cpu2017/results/res2025q1/cpu2017-1.html',
    published: '2025-01',
    cpu: { name: 'AMD EPYC 9555', chips: 2, coresPerChip: 64, mhz: 3200, socket: 'SP5' },
    memory: ddr5,
    memoryDerived: false,
    bootDrives: { count: 1, sizeGb: 960, media: 'SSD', interface: 'NVMe', form: 'M.2' },
    aws: {
      instanceType: 'x8aedz.metal-24xl',
      dataDrives: { count: 2, sizeGb: 3840, media: 'SSD', interface: 'NVMe', form: 'U.2' },
      networkGbps: 75,
    },
    ...overrides,
  };
}

const SERVERS: CatalogServer[] = [
  server({ code: 'SRV-TURIN-01' }),
  server({
    code: 'SRV-TURIN-02',
    vendor: 'HPE',
    model: 'ProLiant DL325 Gen12',
    cpu: { name: 'AMD EPYC 9575F', chips: 1, coresPerChip: 64, mhz: 3300, socket: 'SP5' },
    memory: { ...ddr5, totalGb: 384, dimms: 12 },
    bootDrives: null,
    aws: null,
  }),
  server({
    code: 'SRV-XEON2-01',
    family: 'XEON2',
    vendor: 'Lenovo',
    model: 'ThinkSystem SR850P',
    cpu: {
      name: 'Intel Xeon Gold 6252N',
      chips: 4,
      coresPerChip: 24,
      mhz: 2300,
      socket: 'LGA3647',
    },
    memory: {
      totalGb: 1536,
      dimms: 48,
      dimmGb: 32,
      generation: 'DDR4',
      speed: 2933,
      kind: 'RDIMM',
      organization: '2Rx4',
    },
    bootDrives: {
      count: 2,
      sizeGb: 1200,
      media: 'HDD',
      interface: 'SAS',
      form: '2.5in',
      rpm: 10000,
    },
    aws: {
      instanceType: 'r5d.metal',
      dataDrives: { count: 4, sizeGb: 960, media: 'SSD', interface: 'NVMe', form: 'U.2' },
      networkGbps: 25,
    },
  }),
  server({
    code: 'SRV-ARM-01',
    family: 'ARM',
    vendor: 'AWS',
    model: 'Nitro m8gd.metal-48xl',
    source: 'aws',
    reference: 'https://aws.amazon.com/ec2/instance-types/#m8gd',
    published: '',
    cpu: {
      name: 'AWS Graviton4',
      chips: 2,
      coresPerChip: 96,
      mhz: 2800,
      socket: 'Graviton (AWS Nitro)',
    },
    memoryDerived: true,
    bootDrives: null,
    aws: {
      instanceType: 'm8gd.metal-48xl',
      dataDrives: { count: 6, sizeGb: 1920, media: 'SSD', interface: 'NVMe', form: 'U.2' },
      networkGbps: 50,
    },
  }),
  server({
    code: 'SRV-XEON4-01',
    family: 'XEON4',
    vendor: 'HPE',
    model: 'Compute Scale-up Server 3200',
    cpu: {
      name: 'Intel Xeon Platinum 8454H',
      chips: 16,
      coresPerChip: 32,
      mhz: 2100,
      socket: 'LGA4677',
    },
    memory: { ...ddr5, totalGb: 16384, dimms: 256, dimmGb: 64, speed: 4800 },
    aws: null,
  }),
];

const CATALOG: HardwareCatalog = {
  format: 1,
  sources: {
    spec: { url: 'https://www.spec.org/', rows: 4, usable: 4 },
    aws: { instanceTypes: 2, usable: 2 },
  },
  families: FAMILIES.map((family) => ({ code: family.code, name: family.name })),
  servers: SERVERS,
};

function quantities(target: CatalogServer): Record<string, number> {
  return Object.fromEntries(billOfMaterials(target).map((line) => [line.part.code, line.quantity]));
}

function rows(sink: MemorySink, file: string): string[][] {
  return sink
    .text(file)
    .split('\n')
    .filter((line) => line !== '')
    .slice(1)
    .map(parseCsvLine);
}

function header(sink: MemorySink, file: string): string[] {
  return parseCsvLine(sink.text(file).split('\n')[0] as string);
}

describe('billOfMaterials', () => {
  it('takes CPU, DIMM and drive quantities from the catalog', () => {
    const bom = quantities(SERVERS[0] as CatalogServer);
    expect(bom['CPU-EPYC-9555']).toBe(2);
    expect(bom['DIMM-DDR5-6400-32G-RDIMM-2RX8']).toBe(24);
    expect(bom['SSD-NVME-M2-960']).toBe(1);
    expect(bom['SSD-NVME-U2-3840']).toBe(2);
  });

  it('derives chassis, board, power, network, cables and rack space', () => {
    const bom = quantities(SERVERS[0] as CatalogServer);
    expect(bom).toMatchObject({
      'CHS-DELL-2U': 1,
      'MB-DELL-SP5-2S': 1,
      'PSU-1100W': 2,
      'CBL-PWR-C13-2M': 2,
      'NIC-2X25G-SFP28': 2,
      'CBL-DAC-25G-SFP28-3M': 4,
      'RCK-RAIL-2U': 1,
      'RCK-SPACE-U': 2,
    });
  });

  it('gives servers without a drive in their result a mirrored M.2 boot pair', () => {
    expect(quantities(SERVERS[1] as CatalogServer)['SSD-NVME-M2-480']).toBe(2);
  });

  it('puts spinning boot drives in the HDD category', () => {
    const lines = billOfMaterials(SERVERS[2] as CatalogServer);
    const hdd = lines.find((line) => line.part.category === 'HDD');
    expect(hdd?.part.code).toBe('HDD-SAS-SFF-10K-1200');
    expect(hdd?.quantity).toBe(2);
    expect(hdd?.basis).toBe('spec');
  });

  it('gives AWS Nitro hosts no boot drive and marks their DIMM layout as derived', () => {
    const lines = billOfMaterials(SERVERS[3] as CatalogServer);
    expect(
      lines.filter((line) => line.part.category === 'SSD').map((line) => line.part.code),
    ).toEqual(['SSD-NVME-U2-1920']);
    expect(lines.find((line) => line.part.category === 'DRAM')?.basis).toBe('derived');
  });

  it('builds scale-up systems from 4U chassis modules', () => {
    const bom = quantities(SERVERS[4] as CatalogServer);
    expect(rackUnits(SERVERS[4] as CatalogServer)).toBe(16);
    expect(bom['CHS-HPE-4U']).toBe(4);
    expect(bom['RCK-RAIL-4U']).toBe(4);
    expect(bom['RCK-SPACE-U']).toBe(16);
  });
});

describe('sizing rules', () => {
  it('reads rack units from vendor model numbers', () => {
    const units = (vendor: string, model: string, chips = 2) =>
      rackUnits(
        server({
          code: 'X',
          vendor,
          model,
          cpu: { name: 'AMD EPYC 9555', chips, coresPerChip: 64, mhz: 0, socket: 'SP5' },
        }),
      );
    expect(units('Dell', 'PowerEdge R6725')).toBe(1);
    expect(units('Dell', 'PowerEdge R7725')).toBe(2);
    expect(units('HPE', 'ProLiant DL360 Gen11')).toBe(1);
    expect(units('HPE', 'ProLiant DL380 Gen11')).toBe(2);
    expect(units('HPE', 'ProLiant DL580 Gen10', 4)).toBe(4);
    expect(units('Lenovo', 'ThinkSystem SR635 V3')).toBe(1);
    expect(units('Lenovo', 'ThinkSystem SR665 V3')).toBe(2);
    expect(units('Cisco', 'UCS C225 M8')).toBe(1);
    expect(units('Cisco', 'UCS C245 M8')).toBe(2);
    expect(units('Supermicro', 'SuperServer SYS-222H-TN')).toBe(2);
    expect(units('QCT', 'QuantaGrid D44N-1U')).toBe(1);
  });

  it('sizes redundant power supplies with headroom', () => {
    expect(powerSupplies(500)).toEqual({ watts: 800, count: 2 });
    expect(powerSupplies(1200)).toEqual({ watts: 1600, count: 2 });
    expect(powerSupplies(5000)).toEqual({ watts: 3200, count: 4 });
    expect(estimatedWatts(SERVERS[0] as CatalogServer)).toBe(2 * 192 + 24 * 6 + 3 * 12 + 150);
  });

  it('picks the smallest network card type that needs at most two cards', () => {
    expect(networkCards(25)).toMatchObject({ nic: { gbps: 25 }, count: 1 });
    expect(networkCards(100)).toMatchObject({ nic: { gbps: 25 }, count: 2 });
    expect(networkCards(200)).toMatchObject({ nic: { gbps: 100 }, count: 1 });
    expect(networkCards(600)).toMatchObject({ nic: { gbps: 200 }, count: 2 });
    expect(networkCards(2000)).toMatchObject({ nic: { gbps: 400 }, count: 3 });
  });

  it('builds every server type for two to four data centers', () => {
    for (const target of SERVERS) {
      const dcs = deploymentsOf(HARDWARE_SEED, target);
      expect(dcs.length).toBeGreaterThanOrEqual(2);
      expect(dcs.length).toBeLessThanOrEqual(4);
      expect(new Set(dcs).size).toBe(dcs.length);
      expect(dcs.every((dc) => DATA_CENTERS.some((known) => known.code === dc))).toBe(true);
    }
  });
});

describe('buildHardwareFixture', () => {
  it('writes a fixture that passes the importer validation rules', async () => {
    const sink = new MemorySink();
    const manifest = await buildHardwareFixture(CATALOG, sink);
    const result = await validateFixture(new MemoryReader(sink));
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    // Four families, five family-vendor pairs, five server types.
    expect(manifest.counts.members['SERVER']).toEqual([4, 5, 5]);
    expect(manifest.counts.members['LOCATION']).toEqual([4, DATA_CENTERS.length]);
    const parts = new Set(SERVERS.flatMap((s) => billOfMaterials(s).map((line) => line.part.code)));
    expect(manifest.counts.members['COMPONENT']?.[1]).toBe(parts.size);
    expect(manifest.counts.weeks).toBe(105);
    expect(sink.text(FILES.cubes).split('\n')[1]).toBe(
      'SERVER_DEMAND,Server Demand,SERVER|LOCATION',
    );
  });

  it('explodes the consensus through the bill of materials, per data center', async () => {
    const sink = new MemorySink();
    await buildHardwareFixture(CATALOG, sink);
    const serverValues = rows(sink, FILES.values('SERVER_DEMAND'));
    const componentValues = rows(sink, FILES.values('COMPONENT_DEMAND'));
    const week = 60; // an open week of 2027

    for (const part of ['CPU-EPYC-9555', 'RCK-SPACE-U']) {
      for (const dc of DATA_CENTERS.map((d) => d.code as string)) {
        let expected = 0;
        let built = false;
        for (const target of SERVERS) {
          const quantity = quantities(target)[part] ?? 0;
          const row = serverValues.find(
            (r) => r[1] === 'CONSENSUS' && r[2] === target.code && r[3] === dc,
          );
          if (row !== undefined && quantity > 0) {
            built = true;
            expected += Number(row[4 + week]) * quantity;
          }
        }
        const actual = componentValues.find(
          (r) => r[1] === 'GROSS_REQUIREMENT' && r[2] === part && r[3] === dc,
        );
        if (built) {
          expect(Number(actual?.[4 + week])).toBe(expected);
        } else {
          expect(actual).toBeUndefined();
        }
      }
    }
  });

  it('has actuals in 2026 only and a constant quantity per in every week', async () => {
    const sink = new MemorySink();
    await buildHardwareFixture(CATALOG, sink);
    const header = parseCsvLine(sink.text(FILES.values('SERVER_DEMAND')).split('\n')[0] as string);
    const lastClosed = header.indexOf('Y2026-W52');
    const actual = rows(sink, FILES.values('SERVER_DEMAND')).find((r) => r[1] === 'ACTUAL_UNITS');
    expect(actual?.slice(4, lastClosed + 1).every((cell) => cell !== '')).toBe(true);
    expect(actual?.slice(lastClosed + 1).every((cell) => cell === '')).toBe(true);

    const bom = rows(sink, FILES.values('BOM'));
    const cpu = bom.find((r) => r[2] === 'SRV-TURIN-01' && r[3] === 'CPU-EPYC-9555');
    expect(new Set(cpu?.slice(4))).toEqual(new Set(['2']));
    expect(bom).toHaveLength(SERVERS.reduce((sum, s) => sum + billOfMaterials(s).length, 0));
  });

  it('is byte-identical for one catalog and seed, and changes with the seed', async () => {
    const first = new MemorySink();
    const second = new MemorySink();
    const other = new MemorySink();
    await buildHardwareFixture(CATALOG, first);
    await buildHardwareFixture(CATALOG, second);
    await buildHardwareFixture(CATALOG, other, HARDWARE_SEED + 1);
    for (const file of first.files.keys()) {
      expect(second.text(file)).toBe(first.text(file));
    }
    expect(other.sha256(FILES.values('SERVER_DEMAND'))).not.toBe(
      first.sha256(FILES.values('SERVER_DEMAND')),
    );
  });

  it('describes each server type in its main items file', async () => {
    const sink = new MemorySink();
    await buildHardwareFixture(CATALOG, sink);
    const columns = header(sink, FILES.items('SERVER'));
    const item = rows(sink, FILES.items('SERVER')).find((r) => r[0] === 'SRV-TURIN-01') as string[];
    const cell = (attribute: string): string | undefined => item[columns.indexOf(attribute)];
    expect(item[1]).toBe('Dell PowerEdge R7725 · 2× EPYC 9555');
    expect(cell('FAMILY')).toBe('AMD-EPYC-9005-TURIN');
    expect(cell('VENDOR')).toBe('DELL');
    expect(cell('SOURCE')).toBe('SPEC CPU2017');
    expect(cell('SOCKETS')).toBe('2');
    expect(cell('CORES')).toBe('128');
    expect(cell('MEMORYGB')).toBe('768');
    expect(cell('DATADRIVES')).toBe('2 × 3.84 TB NVMe SSD');
    expect(cell('AWSPROFILE')).toBe('x8aedz.metal-24xl');
    expect(cell('RACKUNITS')).toBe('2');
  });

  it('gives a vendor one value in every family, and does not repeat level attributes', async () => {
    const sink = new MemorySink();
    await buildHardwareFixture(CATALOG, sink);
    const columns = header(sink, FILES.items('SERVER'));
    expect(columns.slice(0, 4)).toEqual(['code', 'name', 'FAMILY', 'VENDOR']);
    // `vendor` of the catalog is the VENDOR attribute, not a second column.
    expect(columns.filter((code) => code.startsWith('VENDOR'))).toEqual(['VENDOR']);
    const hpe = rows(sink, FILES.items('SERVER')).filter(
      (r) => r[columns.indexOf('VENDOR')] === 'HPE',
    );
    expect(hpe).toHaveLength(2);
    expect(new Set(hpe.map((r) => r[columns.indexOf('FAMILY')])).size).toBe(2);
    expect(header(sink, FILES.items('LOCATION'))).toEqual(['code', 'name', 'REGION']);
    // One list value for the vendor, described by its name.
    const list = rows(sink, FILES.attributeValues).filter(
      (r) => r[0] === 'SERVER' && r[1] === 'VENDOR',
    );
    expect(list.filter((r) => r[2] === 'HPE')).toEqual([['SERVER', 'VENDOR', 'HPE', 'HPE']]);
    const attributes = rows(sink, FILES.attributes);
    expect(attributes.filter((r) => r[0] === 'SERVER').slice(0, 2)).toEqual([
      ['SERVER', 'FAMILY', 'Family', 'true'],
      ['SERVER', 'VENDOR', 'Vendor', 'true'],
    ]);
    expect(rows(sink, FILES.dimensions)).toEqual([
      ['SERVER', 'Server', 'Server Type'],
      ['COMPONENT', 'Component', 'Part'],
      ['LOCATION', 'Location', 'Data Center'],
    ]);
  });
});
