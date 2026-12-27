import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const mocks = path.join(root, 'mocks');
  mkdirSync(repo); mkdirSync(mocks);
  for (const name of ['Makefile', 'agents']) cpSync(path.join(source, name), path.join(repo, name), { recursive: true });
  // Skip host login profiles so the test's mocked PATH is preserved.
  writeFileSync(path.join(mocks, 'bash'), '#!/bin/bash\nif [[ $1 == -lc ]]; then exec /bin/bash -c "$2" "${@:3}"; fi\nexec /bin/bash "$@"\n', { mode: 0o755 });
  writeFileSync(path.join(mocks, 'apptainer'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'build') {
  if (process.env.FAIL_BUILD) process.exit(7);
  if (!fs.existsSync(args.at(-1))) process.exit(8);
  fs.writeFileSync(args.at(-2), JSON.stringify(args));
} else {
  const homeIndex = args.indexOf('--home');
  const mount = homeIndex !== -1 ? args[homeIndex + 1] : args[args.indexOf('--bind') + 1];
  const runtime = mount.split(':')[0];
  const config = homeIndex !== -1 ? runtime + '/.gemini/antigravity-cli' : runtime;
  fs.writeFileSync(process.env.CAPTURE, JSON.stringify({gemini: process.env.APPTAINERENV_GEMINI_API_KEY, args, runtime,
    config: fs.readFileSync(config + '/config.json', 'utf8'),
    sqlite: fs.existsSync(config + '/state.sqlite'),
    cache: fs.existsSync(runtime + '/.cache/copilot'),
    token: process.env.APPTAINERENV_COPILOT_GITHUB_TOKEN}));
  process.exit(Number(process.env.CLI_EXIT || 0));
}
`, { mode: 0o755 });
  const env = { ...process.env, PATH: mocks + path.delimiter + process.env.PATH };
  delete env.MAKEFLAGS; delete env.MAKEOVERRIDES; delete env.MFLAGS;
  return {root, repo, env};
}
function run(command, args, f, extra = {}) {
  return spawnSync(command, args, {cwd: f.repo, env: {...f.env, ...extra}, encoding: 'utf8'});
}
for (const agent of ['codex', 'copilot', 'agy']) {
  test(`${agent}: builds locally, installs independently, and preserves version selection`, t => {
    const f = fixture(t);
    const home = path.join(f.root, 'install');
    const sif = path.join(f.root, 'images', agent + '.sif');
    const version = agent === 'agy' ? 'latest' : '1.2.3';
    const args = [`AGENT=${agent}`, `HOME=${home}`, `SLURM_SANDBOX=${sif}`, `AGENT_VERSION=${version}`];
    let result = run('make', ['build', ...args], f);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(home), false);
    const output = path.join(f.repo, agent + '.sif');
    const build = JSON.parse(readFileSync(output));
    assert.ok(build.includes(`${agent.toUpperCase()}_VERSION=${version}`));
    assert.ok(!build.includes('--sandbox'));
    result = run('make', ['server_build', ...args], f);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(sif, 'utf8'), readFileSync(output, 'utf8'));
    const installed = path.join(home, 'bin', agent);
    assert.equal(readFileSync(installed, 'utf8'), readFileSync(path.join(f.repo, 'agents', agent, 'launcher'), 'utf8'));
    assert.ok(statSync(installed).mode & 0o111);
    writeFileSync(sif, 'previous image');
    result = run('make', ['server_build', ...args], f, {FAIL_BUILD: '1'});
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(sif, 'utf8'), 'previous image');
  });
  test(`${agent}: launcher binds config, forwards arguments, and cleans up on failure`, t => {
    const f = fixture(t);
    const config = path.join(f.root, 'config'); mkdirSync(config);
    writeFileSync(path.join(config, 'config.json'), '{}');
    writeFileSync(path.join(config, 'state.sqlite'), 'excluded');
    const sif = path.join(f.root, 'test.sif'); writeFileSync(sif, 'mock');
    const capture = path.join(f.root, 'capture.json');
    const env = {AGENT_SANDBOX: sif, [`${agent.toUpperCase()}_HOME`]: config,
      CAPTURE: capture, CLI_EXIT: '19', GEMINI_API_KEY: 'gemini-test-key', COPILOT_GITHUB_TOKEN: 'test-token'};
    const launcher = `./agents/${agent}/launcher`;
    const result = run(launcher, [f.repo, '--model', 'model with spaces'], f, env);
    assert.equal(result.status, 19, result.stderr);
    const call = JSON.parse(readFileSync(capture));
    assert.deepEqual(call.args.slice(-2), ['--model', 'model with spaces']);
    if (agent === 'agy') {
      assert.deepEqual(call.args.slice(-4, -2), ['agy', '--dangerously-skip-permissions']);
      assert.ok(call.args.includes('--home'));
      assert.ok(call.args.includes(`${call.runtime}:/home/agy`));
      assert.ok(!call.args.includes('HOME=/home/agy'));
      assert.equal(call.gemini, 'gemini-test-key');
      assert.ok(!call.args.join(' ').includes('gemini-test-key'));
    } else {
      assert.ok(call.args.includes(agent === 'codex' ? 'danger-full-access' : '--allow-all'));
    }
    assert.ok(call.args.includes(`${f.repo}:/workspace`));
    assert.ok(call.args.includes('--cleanenv'));
    assert.equal(call.config, '{}');
    assert.equal(call.sqlite, false);
    assert.equal(existsSync(call.runtime), false);
    if (agent === 'copilot') {
      assert.equal(call.cache, true);
      assert.ok(call.args.includes('XDG_CACHE_HOME=/home/copilot/.copilot/.cache'));
      assert.ok(call.args.includes('COPILOT_CACHE_HOME=/home/copilot/.copilot/.cache/copilot'));
      assert.equal(call.token, 'test-token');
      assert.ok(!call.args.includes('test-token'));
    }
    const missing = run(launcher, [], f, {...env, AGENT_SANDBOX: path.join(f.root, 'missing.sif')});
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /SIF image not found/);
  });
}
test('unknown agents fail before building', t => {
  const f = fixture(t);
  const result = run('make', ['build', 'AGENT=unknown'], f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown AGENT/);
});

test('Copilot build test uses writable temporary cache and cleans up on failure', t => {
  const f = fixture(t);
  const mocks = path.join(f.root, 'mocks');
  const capture = path.join(f.root, 'test-cache.json');
  writeFileSync(path.join(mocks, 'copilot'), `#!${process.execPath}
const fs = require('fs');
const cache = process.env.COPILOT_CACHE_HOME;
fs.writeFileSync(cache + '/extraction-check', 'ok');
fs.writeFileSync(process.env.CAPTURE, JSON.stringify({cache, config: process.env.COPILOT_HOME}));
process.exit(23);
`, {mode: 0o755});
  for (const name of ['ps', 'curl', 'jq', 'rg', 'make']) {
    writeFileSync(path.join(mocks, name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  }
  const definition = readFileSync(path.join(f.repo, 'agents/copilot/copilot.def'), 'utf8');
  const script = definition.split('%test\n')[1];
  const result = run('/bin/sh', ['-c', script], f, {CAPTURE: capture});
  assert.equal(result.status, 23, result.stderr);
  const paths = JSON.parse(readFileSync(capture));
  assert.match(paths.cache, /^\/tmp\/copilot-test\.[^/]+\/cache\/copilot$/);
  assert.equal(existsSync(path.dirname(paths.config)), false);
});
