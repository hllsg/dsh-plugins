#!/usr/bin/env node
/**
 * dsh-session-cleanup — bundle manifest pre-flight check.
 *
 * Validates a local DSH bundle directory against the requirements documented in
 * the shipped cordis-plugin-development skill (SKILL.md / references/host-plugin.md)
 * before it is installed with `plugin_manager` (`install_bundle`).
 *
 * The checks are offline and read-only: nothing is written, no profile is touched.
 *
 * Usage:
 *   node scripts/check-manifest.mjs [--plugin-dir <dir>] [--json]
 *
 * Exit codes: 0 = PASS (warnings allowed), 1 = FAIL, 2 = usage error.
 */

import fs from 'node:fs';
import path from 'node:path';

const ICON_LIMIT_BYTES = 256 * 1024; // host-plugin.md: "up to 256 KiB"
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

const HELP = `dsh-session-cleanup bundle manifest check

Usage:
  node scripts/check-manifest.mjs [options]

Options:
  --plugin-dir <dir>  Bundle package directory (default: the parent of this script)
  --json              Print a machine-readable JSON report
  -h, --help          Show this help

Exit codes: 0 = PASS (warnings allowed), 1 = FAIL, 2 = usage error.

Checked, per docs/skills cordis-plugin-development SKILL.md:7,10 and references/host-plugin.md:
  - package.json parses; "type": "module"
  - exports "." resolves to an existing host entry file
  - exports "./client" resolves to an existing client bundle file
  - exports "./locale/*.json" and "./icon" declared and resolvable
  - dsh.bundle.patch path(s) exist, stay inside the package, and parse as insert/existing YAML ops
  - dsh.client: platform "web", boolean "immediately", non-empty string "inject"
  - files[] matches every runtime file (main, client, patch, icon, locale)
  - locale/en.json and locale/zh.json parse and carry meta.title + meta.description
  - icon is a valid SVG/PNG/JPEG/WebP inside the package, at most 256 KiB
`;

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = { pluginDir: path.resolve(import.meta.dirname, '..'), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) fail(`${arg} requires a value`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--plugin-dir':
        options.pluginDir = path.resolve(value());
        break;
      case '--json':
        options.json = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        fail(`unknown argument: ${arg} (see --help)`);
    }
  }
  return options;
}

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${file}: ${error.code ?? error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${file} is not valid JSON: ${error.message}`);
  }
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Resolve an exports target ("lib/index.js") to a package-relative posix path. */
function resolveExportTarget(target) {
  if (typeof target !== 'string') return undefined;
  const normalized = target.replace(/^\.\//, '');
  return normalized;
}

function insidePackage(rootReal, candidate) {
  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch {
    return false;
  }
  const rel = path.relative(rootReal, real);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Match a package-relative posix path against a files[] entry (exact, or segment globs). */
function matchesFilesEntry(entry, candidate) {
  if (entry === candidate) return true;
  if (!entry.includes('*')) return candidate.startsWith(`${entry.replace(/\/$/, '')}/`);
  const escaped = entry
    .split(/(\*\*|\*)/)
    .map((part) => {
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${escaped}$`).test(candidate);
}

/** True when a files[] entry matches at least one real file in the package. */
function filesEntryMatchesAnything(pluginDir, entry) {
  const walk = (dir, rel) => {
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const dirent of dirents) {
      if (dirent.name === 'node_modules' || dirent.name === '.git') continue;
      const candidate = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
      if (dirent.isDirectory()) {
        if (walk(path.join(dir, dirent.name), candidate)) return true;
      } else if (matchesFilesEntry(entry, candidate)) {
        return true;
      }
    }
    return false;
  };
  return walk(pluginDir, '');
}

/** Parse a cordis patch YAML lite: we only need insert/existing entries with id and name. */
function parsePatchOps(file) {
  const text = fs.readFileSync(file, 'utf8');
  const ops = [];
  let currentOp;
  let currentEntry;
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();
    const opMatch = /^- (insert|existing|remove|patch):$/.exec(line);
    if (opMatch) {
      currentOp = { op: opMatch[1], entries: [] };
      ops.push(currentOp);
      currentEntry = undefined;
      continue;
    }
    const entryStart = /^\s*- id:\s*(.+)$/.exec(line);
    if (currentOp && entryStart) {
      currentEntry = { id: entryStart[1].replace(/^['"]|['"]$/g, '') };
      currentOp.entries.push(currentEntry);
      continue;
    }
    if (currentEntry) {
      const nameMatch = /^name:\s*(.+)$/.exec(line);
      if (nameMatch) currentEntry.name = nameMatch[1].replace(/^['"]|['"]$/g, '');
      const disabledMatch = /^disabled:\s*(.+)$/.exec(line);
      if (disabledMatch) currentEntry.disabled = disabledMatch[1].trim();
      void indent;
    }
  }
  return ops;
}

function iconMagicOk(file) {
  const bytes = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.svg') {
    const text = bytes.toString('utf8').trimStart();
    return text.startsWith('<?xml') || text.startsWith('<svg');
  }
  if (ext === '.png') return bytes.subarray(0, 8).equals(PNG_MAGIC);
  if (ext === '.jpg' || ext === '.jpeg') return bytes.subarray(0, 3).equals(JPEG_MAGIC);
  if (ext === '.webp') return bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const pluginDir = options.pluginDir;
  const checks = [];
  const record = (id, severity, detail) => checks.push({ id, severity, detail });
  const pass = (id, detail) => record(id, 'PASS', detail);
  const warn = (id, detail) => record(id, 'WARN', detail);
  const failCheck = (id, detail) => record(id, 'FAIL', detail);

  let packageJson;
  try {
    packageJson = readJson(path.join(pluginDir, 'package.json'));
  } catch (error) {
    failCheck('package.json', error.message);
    return finish(pluginDir, checks, options);
  }
  pass('package.json', `parses (name: ${packageJson.name ?? '<missing>'}, version: ${packageJson.version ?? '<missing>'})`);
  if (typeof packageJson.name !== 'string' || packageJson.name.trim() === '') failCheck('name', 'package.json "name" must be a non-empty string');
  else pass('name', packageJson.name);
  if (packageJson.type === 'module') pass('type', '"type": "module"');
  else failCheck('type', `package.json "type" must be "module" (found: ${JSON.stringify(packageJson.type)})`);

  const rootReal = fs.realpathSync.native(pluginDir);
  const exportsField = packageJson.exports;
  if (exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    failCheck('exports', 'package.json "exports" must be an object with ".", "./client", "./locale/*.json", "./icon"');
  } else {
    const entryTarget = exportsField['.'];
    const clientTarget = exportsField['./client'];
    const localeTarget = exportsField['./locale/*.json'];
    const iconTarget = exportsField['./icon'];
    if (entryTarget === undefined) failCheck('exports "."', 'missing "." host entry export');
    else {
      const rel = resolveExportTarget(entryTarget);
      const file = path.join(pluginDir, rel);
      if (!exists(file)) failCheck('exports "."', `"${entryTarget}" does not resolve to a file (${toPosix(rel)})`);
      else if (!insidePackage(rootReal, file)) failCheck('exports "."', `"${entryTarget}" escapes the package directory`);
      else pass('exports "."', `-> ${toPosix(rel)}`);
    }
    if (clientTarget === undefined) failCheck('exports "./client"', 'missing "./client" export (required by dsh.client discovery)');
    else {
      const rel = resolveExportTarget(clientTarget);
      const file = path.join(pluginDir, rel);
      if (!exists(file)) failCheck('exports "./client"', `"${clientTarget}" does not resolve to a file (${toPosix(rel)})`);
      else if (!insidePackage(rootReal, file)) failCheck('exports "./client"', `"${clientTarget}" escapes the package directory`);
      else pass('exports "./client"', `-> ${toPosix(rel)}`);
    }
    if (localeTarget === undefined) failCheck('exports "./locale/*.json"', 'missing locale export (display metadata is read without activation)');
    else pass('exports "./locale/*.json"', `${JSON.stringify(localeTarget)}`);
    if (iconTarget === undefined) failCheck('exports "./icon"', 'missing icon export');
    else pass('exports "./icon"', `${JSON.stringify(iconTarget)}`);
  }

  // dsh.bundle.patch
  const bundle = packageJson.dsh?.bundle;
  const patchPaths = [];
  if (bundle === undefined || typeof bundle !== 'object') {
    failCheck('dsh.bundle.patch', 'package.json has no "dsh.bundle" — the package cannot be selected as a bundle layer');
  } else if (typeof bundle.patch === 'string') {
    patchPaths.push(bundle.patch);
  } else if (Array.isArray(bundle.patch) && bundle.patch.every((item) => typeof item === 'string')) {
    patchPaths.push(...bundle.patch);
  } else {
    failCheck('dsh.bundle.patch', 'dsh.bundle.patch must be a file path or a list of file paths');
  }
  const insertIds = new Set();
  const insertNames = new Set();
  for (const patchRel of patchPaths) {
    const file = path.join(pluginDir, patchRel);
    if (!exists(file)) {
      failCheck('dsh.bundle.patch', `patch file not found: ${toPosix(patchRel)}`);
      continue;
    }
    if (!insidePackage(rootReal, file)) {
      failCheck('dsh.bundle.patch', `patch file escapes the package directory: ${toPosix(patchRel)}`);
      continue;
    }
    try {
      const ops = parsePatchOps(file);
      const inserts = ops.filter((op) => op.op === 'insert');
      if (inserts.length === 0) failCheck('patch inserts', `${toPosix(patchRel)} has no "- insert:" operation`);
      let entries = 0;
      for (const op of inserts) {
        for (const entry of op.entries) {
          entries += 1;
          if (typeof entry.id !== 'string' || entry.id === '') failCheck('patch insert id', `${toPosix(patchRel)}: an insert entry has no id`);
          else insertIds.add(entry.id);
          if (typeof entry.name !== 'string' || entry.name === '') failCheck('patch insert name', `${toPosix(patchRel)}: insert entry "${entry.id ?? '<no id>'}" has no name`);
          else insertNames.add(entry.name);
        }
      }
      if (entries === 0) failCheck('patch inserts', `${toPosix(patchRel)}: insert list has no entries`);
      else pass('dsh.bundle.patch', `${toPosix(patchRel)}: ${inserts.length} insert op(s), ${entries} entr(ies)`);
    } catch (error) {
      failCheck('dsh.bundle.patch', `cannot parse ${toPosix(patchRel)}: ${error.message}`);
    }
  }
  if (insertNames.size > 0 && typeof packageJson.name === 'string' && !insertNames.has(packageJson.name)) {
    warn('patch insert name', `insert name(s) ${[...insertNames].map((n) => JSON.stringify(n)).join(', ')} differ from package name ${JSON.stringify(packageJson.name)}; the loader resolves the inserted 'name' as a package/module id`);
  }
  if (bundle?.platforms !== undefined && !(Array.isArray(bundle.platforms) && bundle.platforms.includes(process.platform))) {
    failCheck('dsh.bundle.platforms', `declared platforms ${JSON.stringify(bundle.platforms)} do not include the current platform "${process.platform}"`);
  }

  // dsh.client
  const client = packageJson.dsh?.client;
  if (client === null || typeof client !== 'object' || Array.isArray(client)) {
    failCheck('dsh.client', 'package.json has no "dsh.client" object — no browser bundle will be loaded');
  } else {
    if (client.platform === 'web') pass('dsh.client.platform', 'web');
    else failCheck('dsh.client.platform', `must be "web" (found: ${JSON.stringify(client.platform)})`);
    if (typeof client.immediately === 'boolean') pass('dsh.client.immediately', String(client.immediately));
    else failCheck('dsh.client.immediately', 'must be a boolean (recommended: true for a sidebar action)');
    if (Array.isArray(client.inject) && client.inject.length > 0 && client.inject.every((item) => typeof item === 'string' && item.trim() !== '')) {
      pass('dsh.client.inject', `${client.inject.length} activation-order entr(ies)`);
    } else if (client.inject === undefined) {
      failCheck('dsh.client.inject', 'must be a non-empty array of client module ids (activation ordering)');
    } else {
      failCheck('dsh.client.inject', 'must be a non-empty array of strings');
    }
  }

  // files[] coverage
  const filesField = packageJson.files;
  if (!Array.isArray(filesField) || filesField.some((item) => typeof item !== 'string')) {
    failCheck('files[]', 'package.json "files" must be an array of paths (a linked directory is not filtered, but a packed tarball and install diagnostics rely on it)');
  } else {
    const covered = (rel) => filesField.some((entry) => matchesFilesEntry(entry.replace(/^\.\//, ''), rel));
    const runtime = [];
    const addRuntime = (rel, label) => {
      if (typeof rel === 'string' && rel !== '') runtime.push({ rel: rel.replace(/^\.\//, ''), label });
    };
    if (typeof packageJson.main === 'string') addRuntime(packageJson.main, 'host entry (main)');
    if (typeof exportsField === 'object' && exportsField !== null) addRuntime(resolveExportTarget(exportsField['.']), 'host entry (exports ".")');
    if (typeof exportsField === 'object' && exportsField !== null) addRuntime(resolveExportTarget(exportsField['./client']), 'client bundle');
    for (const patchRel of patchPaths) addRuntime(patchRel, 'bundle patch');
    const iconRel = typeof exportsField === 'object' && exportsField !== null ? resolveExportTarget(exportsField['./icon']) : undefined;
    addRuntime(iconRel ?? (typeof packageJson.icon === 'string' ? packageJson.icon : undefined), 'icon');
    const localeDir = path.join(pluginDir, 'locale');
    if (fs.existsSync(localeDir) && fs.statSync(localeDir).isDirectory()) {
      for (const entry of fs.readdirSync(localeDir).sort()) {
        if (entry.toLowerCase().endsWith('.json')) runtime.push({ rel: `locale/${entry}`, label: 'locale metadata' });
      }
    }
    const seen = new Set();
    for (const item of runtime) {
      if (seen.has(item.rel)) continue;
      seen.add(item.rel);
      if (covered(item.rel)) pass('files[] coverage', `${item.rel} (${item.label}) is listed`);
      else failCheck('files[] coverage', `${item.rel} (${item.label}) is NOT matched by any "files" entry; add it so a packed bundle keeps every runtime file`);
    }
    for (const entry of filesField) {
      const bare = entry.replace(/^\.\//, '');
      if (!filesEntryMatchesAnything(pluginDir, bare)) {
        warn('files[] entry', `"${entry}" matches no file in the bundle (harmless for a linked install, but it is dead weight in a packed tarball)`);
      }
    }
  }

  // locale metadata
  const localeDir = path.join(pluginDir, 'locale');
  const requiredLocales = ['en.json', 'zh.json'];
  if (!fs.existsSync(localeDir)) {
    failCheck('locale', 'missing locale/ directory; Plugin Manager and Settings read meta.title/meta.description from exported locale JSON');
  } else {
    for (const name of requiredLocales) {
      const file = path.join(localeDir, name);
      if (!exists(file)) {
        failCheck('locale', `missing locale/${name} (display metadata is required for the plugin list)`);
        continue;
      }
      try {
        const locale = readJson(file);
        const title = locale?.meta?.title;
        const description = locale?.meta?.description;
        if (typeof title !== 'string' || title.trim() === '') failCheck('locale', `locale/${name}: meta.title must be a non-empty string`);
        else if (typeof description !== 'string' || description.trim() === '') failCheck('locale', `locale/${name}: meta.description must be a non-empty string`);
        else pass('locale', `locale/${name}: meta.title/meta.description present`);
      } catch (error) {
        failCheck('locale', error.message);
      }
    }
    for (const entry of fs.readdirSync(localeDir).sort()) {
      if (!entry.toLowerCase().endsWith('.json') || requiredLocales.includes(entry)) continue;
      const file = path.join(localeDir, entry);
      try {
        const locale = readJson(file);
        const title = locale?.meta?.title;
        const description = locale?.meta?.description;
        if (typeof title === 'string' && title.trim() !== '' && typeof description === 'string' && description.trim() !== '') pass('locale', `locale/${entry}: parses with meta.title/meta.description`);
        else warn('locale', `locale/${entry}: parses but meta.title/meta.description is incomplete`);
      } catch (error) {
        warn('locale', `locale/${entry}: ${error.message}`);
      }
    }
  }

  // icon
  const iconRel = typeof iconField(packageJson) === 'string' ? iconField(packageJson) : undefined;
  if (iconRel === undefined) {
    failCheck('icon', 'no icon exported from "./icon" and no top-level "icon" in package.json');
  } else {
    const file = path.join(pluginDir, iconRel);
    if (!exists(file)) {
      failCheck('icon', `icon file not found: ${toPosix(iconRel)}`);
    } else if (!insidePackage(rootReal, file)) {
      failCheck('icon', `icon escapes the package directory: ${toPosix(iconRel)}`);
    } else {
      const size = fs.statSync(file).size;
      const ext = path.extname(file).toLowerCase();
      if (!['.svg', '.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        failCheck('icon', `unsupported icon type ${JSON.stringify(ext)}; allowed: SVG, PNG, JPEG, WebP`);
      } else if (size > ICON_LIMIT_BYTES) {
        failCheck('icon', `icon is ${size} bytes; the limit is 256 KiB (${ICON_LIMIT_BYTES} bytes)`);
      } else if (!iconMagicOk(file)) {
        failCheck('icon', `icon does not look like a valid ${ext.slice(1).toUpperCase()} file: ${toPosix(iconRel)}`);
      } else {
        pass('icon', `${toPosix(iconRel)} (${size} bytes, ${ext.slice(1).toUpperCase()})`);
      }
    }
  }

  // informational: version gating inputs (the host refuses incompatible ranges at install time)
  if (packageJson.engines?.dsh !== undefined) {
    warn('engines.dsh', `${JSON.stringify(packageJson.engines.dsh)} — this range decides DSH compatibility on its own; verify it against the runtime version`);
  }
  const dshPeers = Object.entries(packageJson.peerDependencies ?? {}).filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'));
  if (dshPeers.length > 0) {
    warn('peerDependencies', `DSH peer ranges are checked against the runtime version at install time: ${dshPeers.map(([name, range]) => `${name}@${range}`).join(', ')}`);
  }

  return finish(pluginDir, checks, options);
}

function iconField(packageJson) {
  const exportsField = packageJson.exports;
  if (exportsField !== null && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const target = exportsField['./icon'];
    if (typeof target === 'string') return resolveExportTarget(target);
    if (target !== undefined) {
      const nested = target?.default ?? target?.import ?? target?.require;
      if (typeof nested === 'string') return resolveExportTarget(nested);
    }
  }
  if (typeof packageJson.icon === 'string') return packageJson.icon;
  return undefined;
}

function finish(pluginDir, checks, options) {
  const failed = checks.filter((check) => check.severity === 'FAIL');
  const warned = checks.filter((check) => check.severity === 'WARN');
  const passed = checks.filter((check) => check.severity === 'PASS');
  const report = {
    pluginDir,
    ok: failed.length === 0,
    passed: passed.length,
    warnings: warned.length,
    failed: failed.length,
    checks,
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, undefined, 2)}\n`);
  } else {
    process.stdout.write(`dsh-session-cleanup manifest check — ${pluginDir}\n`);
    for (const check of checks) {
      process.stdout.write(`${check.severity.padEnd(4)} ${check.id}${check.detail === undefined ? '' : ` — ${check.detail}`}\n`);
    }
    process.stdout.write(`\nsummary: ${passed.length} passed, ${failed.length} failed, ${warned.length} warning(s)\n`);
    process.stdout.write(failed.length === 0 ? 'RESULT: PASS\n' : 'RESULT: FAIL — fix the FAIL lines above before installing with plugin_manager\n');
  }
  return failed.length === 0 ? 0 : 1;
}

try {
  const code = main();
  process.exitCode = code;
} catch (error) {
  process.stderr.write(`check-manifest: ${error?.message ?? error}\n`);
  process.exitCode = 2;
}
