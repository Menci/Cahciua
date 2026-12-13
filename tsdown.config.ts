import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig } from 'tsdown';

interface PackageJson {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const collectExternalDeps = (): RegExp[] => {
  const packagePaths = ['package.json'];
  for (const entry of readdirSync('packages', { withFileTypes: true })) {
    if (entry.isDirectory()) {
      packagePaths.push(join('packages', entry.name, 'package.json'));
    }
  }

  const names = new Set<string>();
  for (const pkgPath of packagePaths) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJson;
    for (const dep of [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]) {
      if (!dep.startsWith('@cahciua/')) {
        names.add(dep);
      }
    }
  }

  return Array.from(names, (name) => new RegExp(`^${escapeRegex(name)}(?:/|$)`));
};

export default defineConfig({
  entry: { index: 'packages/core/src/main.ts' },
  format: 'esm',
  dts: false,
  clean: true,
  deps: {
    alwaysBundle: [/^@cahciua\//],
    neverBundle: collectExternalDeps(),
  },
});
