/**
 * Generator tests — the regression guard for ADR 002.
 *
 * The ADR exists because the naive form (module-level data) compiles on the author's machine
 * and fails in `workpeg ui build` with `Unknown name in expression`. These tests assert the
 * *absence* of that shape in the emitted Python, and that the output is byte-stable.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { TABLE_ALIASES, TABLES, workpegColumns } from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import {
  buildPython,
  GENERATED_FILE,
  GENERATED_HEADER,
  GENERATED_INIT,
  PEG_UI_SEED_FILE,
  pythonString,
  pythonValue,
  shapeRow,
} from '../src/gen-peg';
import { validateSeed } from '../src/validate';

const report = validateSeed();

describe('python literals', () => {
  it('escapes non-ASCII so the file is byte-stable whatever the checkout does', () => {
    expect(pythonString('Kigali — Rwanda’s capital')).toBe(
      '"Kigali \\u2014 Rwanda\\u2019s capital"',
    );
    expect(pythonString('Léa')).toBe('"L\\u00e9a"');
    expect(pythonString('plain')).toBe('"plain"');
    expect(pythonString('quo"te')).toBe('"quo\\"te"');
    expect(pythonString('back\\slash')).toBe('"back\\\\slash"');
  });

  it('emits None for null and keeps integers integral', () => {
    expect(pythonValue(null)).toBe('None');
    expect(pythonValue(150000)).toBe('150000');
    expect(pythonValue(true)).toBe('True');
    expect(pythonValue(false)).toBe('False');
    expect(pythonValue(-1.9441)).toBe('-1.9441');
    expect(pythonValue(0)).toBe('0');
  });
});

describe('row shaping', () => {
  it('drops the replica-only sync_state column', () => {
    const columns = workpegColumns(TABLES.locations.columns).map((meta) => meta.name);
    expect(columns).not.toContain('sync_state');
    const shaped = shapeRow('locations', { ref: 'loc_x', name: 'Kigali', sync_state: 'synced' });
    expect(shaped.map(([name]) => name)).toContain('sync_state');
    // …but only because it was handed in explicitly; the contract columns come first, in order.
    expect(shaped.slice(0, columns.length).map(([name]) => name)).toEqual(columns);
  });

  it('emits every contract column for every row', () => {
    for (const alias of TABLE_ALIASES) {
      const columns = workpegColumns(TABLES[alias].columns).map((meta) => meta.name);
      for (const row of report.tables.get(alias)?.rows ?? []) {
        const shaped = shapeRow(alias, row).map(([name]) => name);
        expect(shaped.slice(0, columns.length)).toEqual(columns);
        expect(shaped).toHaveLength(columns.length);
      }
    }
  });
});

describe('generated module', () => {
  const source = buildPython(
    new Map(TABLE_ALIASES.map((alias) => [alias, report.tables.get(alias)?.rows ?? []] as const)),
  );

  it('starts with the mandated header', () => {
    expect(source).toContain(GENERATED_HEADER);
    expect(source.split('\n')[0]).toMatch(/^"""/);
  });

  it('has one seed_rows_* method per table', () => {
    for (const alias of TABLE_ALIASES) {
      expect(source).toContain(`    def seed_rows_${alias}(self):`);
    }
    const methods = source.match(/def seed_rows_[a-z_]+\(self\):/g) ?? [];
    expect(methods).toHaveLength(TABLE_ALIASES.length);
  });

  it('contains no module-level list or dict assignment (ADR 002 regression guard)', () => {
    // A module-level assignment is any line starting in column 0 with NAME = ...
    const moduleAssignments = source
      .split('\n')
      .filter((line) => /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line));
    expect(moduleAssignments).toEqual(['SEED_VERSION = "1"']);
    // And the value must be a scalar literal: a string, a number or a boolean.
    for (const line of moduleAssignments) {
      const value = line.slice(line.indexOf('=') + 1).trim();
      expect(value).toMatch(/^(".*"|'[^']*'|-?\d+(\.\d+)?|True|False)$/);
    }
    // No module-level structure literals anywhere outside a method body either.
    for (const line of source.split('\n')) {
      if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
      if (line.startsWith(' ') || line.startsWith('\t') || line === '') continue;
      expect(line.startsWith('[') || line.startsWith('{'), `module-level literal: ${line}`).toBe(
        false,
      );
    }
  });

  it('imports only widgets from workpeg.ui — never another generated module', () => {
    const imports = source.split('\n').filter((line) => /^(from|import)\s/.test(line));
    expect(imports).toEqual([
      'from workpeg.ui import Button, Column, Component, Row, Spinner, State, Text, store, workpeg',
    ]);
  });

  it('requires explicit owner approval and protects non-demo tables', () => {
    expect(source).toContain('if not self.owner_allowed:');
    expect(source).toContain('workpeg.get_tables("safari-os")');
    expect(source).toContain('def table_alias(self, table):');
    expect(source).toContain('name == "trajets_(fixed_route_prices)"');
    expect(source).toContain('Non-demo records already exist');
    expect(source).toContain('Existing records were preserved.');
    expect(source).toContain('self.demo_review_rows()');
  });

  it('wraps seed records in Workpeg row payloads with data and position', () => {
    expect(source).toContain(
      'payloads.append({"data": row, "position": position})',
    );
    expect(source).toContain(
      'workpeg.add_rows(found["uuid"], self.seed_write_payloads(fresh))',
    );
    expect(source).toContain(
      'workpeg.add_rows(cached["uuid"], self.seed_write_payloads(fresh))',
    );
    expect(source).not.toContain('workpeg.add_rows(found["uuid"], fresh)');
    expect(source).not.toContain('workpeg.add_rows(cached["uuid"], fresh)');
  });

  it('is byte-identical across two builds', () => {
    const again = buildPython(
      new Map(TABLE_ALIASES.map((alias) => [alias, report.tables.get(alias)?.rows ?? []] as const)),
    );
    expect(again).toBe(source);
  });

  it('sorts rows by ref', () => {
    const tripRefs = (report.tables.get('trips')?.rows ?? []).map((row) => String(row['ref']));
    const sorted = [...tripRefs].sort();
    expect(tripRefs).toEqual(sorted);
  });

  it('keeps money as bare integers (no decimal point, no quote)', () => {
    const trajets = report.tables.get('trajets')?.rows ?? [];
    for (const trajet of trajets) {
      const line = `"prix_usd": ${String(trajet['prix_usd'])}`;
      expect(source).toContain(line);
    }
    expect(source).not.toMatch(/"prix_usd": "\d+/);
  });

  it('keeps timestamps as ISO strings', () => {
    expect(source).toMatch(/"created_at": "2026-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/);
  });
});

describe('committed file', () => {
  it('exists and matches a fresh build (run `pnpm gen` when this fails)', () => {
    const committed = readFileSync(GENERATED_FILE, 'utf8');
    const fresh = buildPython(
      new Map(TABLE_ALIASES.map((alias) => [alias, report.tables.get(alias)?.rows ?? []] as const)),
    );
    expect(committed).toBe(fresh);
    expect(readFileSync(PEG_UI_SEED_FILE, 'utf8')).toBe(fresh);
  });

  it('passes `python -c "import ast; ast.parse(...)"`', () => {
    // Cheap syntactic gate before the real compiler runs; the build probe is the authority.
    const source = readFileSync(GENERATED_FILE, 'utf8');
    const script = 'import ast,sys; ast.parse(sys.stdin.read())';
    expect(() =>
      execFileSync('python3', ['-c', script], { input: source, stdio: ['pipe', 'pipe', 'pipe'] }),
    ).not.toThrow();
  });
});

describe('generateSeedPython', () => {
  it('writes the file and the package marker', async () => {
    const { generateSeedPython } = await import('../src/gen-peg');
    const result = generateSeedPython({ write: true });
    expect(result.rowCount).toBe(report.totalRows);
    expect(readFileSync(GENERATED_FILE, 'utf8')).toBe(result.content);
    expect(readFileSync(PEG_UI_SEED_FILE, 'utf8')).toBe(result.content);
    expect(
      readFileSync(GENERATED_INIT, 'utf8'),
    ).toContain('Generated seed package');
  });

  it('is idempotent: a second run reports no change and the same bytes', async () => {
    const { generateSeedPython } = await import('../src/gen-peg');
    const first = generateSeedPython({ write: true });
    const second = generateSeedPython({ write: true });
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  }, 20000);
});
