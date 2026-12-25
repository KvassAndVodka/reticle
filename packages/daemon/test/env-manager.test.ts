import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EnvConflictError, EnvManager, EnvRequestError, PLAN_SKILL } from '../src/env-manager.ts';
import { SessionStore } from '../src/store.ts';
import { createTempDir } from './git-repo.ts';

afterEach(() => vi.unstubAllEnvs());

/** A home folder that belongs to this test only. `at` gives a path in it. */
function setUp(...folders: string[]) {
  const home = createTempDir();
  const store = new SessionStore(path.join(createTempDir(), 'reticle.db'));
  onTestFinished(() => store.close());
  const at = (file: string) => path.join(home, file);
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), content);
  };
  const addSkill = (name: string) => write(`.agents/skills/${name}/SKILL.md`, `# ${name}`);
  for (const folder of folders) fs.mkdirSync(at(folder), { recursive: true });
  const env = new EnvManager(home, store);
  /** Paths in the home folder, by status. */
  const paths = (status: string) =>
    env
      .getReport()
      .targets.filter((target) => target.status === status)
      .map((target) => path.relative(home, target.path));
  return { home, store, env, at, write, addSkill, paths };
}

/** Every path below `dir`, with the content of each file and the target of each link. */
const snapshot = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return `${file} -> ${fs.readlinkSync(file)}`;
      return entry.isFile() ? `${file}: ${fs.readFileSync(file, 'utf8')}` : [file, ...snapshot(file)];
    })
    .sort();

const PLAN_FILE = '.agents/skills/reticle-plan/SKILL.md';

describe('consent', () => {
  it('lists everything that it would create, and creates nothing', () => {
    const { home, env, at, write, addSkill, paths } = setUp('.claude', '.gemini');
    addSkill('review');
    write('.agents/AGENTS.md', 'Be brief');
    write('.agents/skills/README.md', 'not a skill');
    const before = snapshot(home);

    expect(env.getReport()).toMatchObject({ consent: null, warnings: [], suggestions: [], mcpServers: [] });
    expect(paths('missing')).toEqual([
      PLAN_FILE,
      '.claude/skills/reticle-plan',
      '.claude/skills/review',
      '.claude/CLAUDE.md',
      '.gemini/config/skills.json',
      '.gemini/GEMINI.md',
    ]);
    expect(() => env.sync()).toThrow(EnvConflictError);
    env.getRule('reticle-plan');
    env.decline();
    expect(env.getReport().consent).toBe('declined');
    expect(() => env.sync([at('.claude/CLAUDE.md')])).toThrow(EnvConflictError);
    expect(snapshot(home)).toEqual(before);
  });

  it('skips a Harness without a home folder, and instructions that do not exist', () => {
    const { env, paths } = setUp('.gemini');
    expect(paths('missing')).toEqual([PLAN_FILE, '.gemini/config/skills.json']);
    env.accept([], []);
    expect(paths('missing')).toHaveLength(2);
  });

  it('creates the accepted targets with absolute links', () => {
    const { env, at, write, addSkill, paths } = setUp('.claude', '.gemini');
    addSkill('review');
    write('.agents/AGENTS.md', 'Be brief');
    const report = env.accept(env.getReport().targets.map((target) => target.path), []);

    expect(report).toMatchObject({ consent: 'accepted', warnings: [], suggestions: [] });
    expect(paths('missing')).toEqual([]);
    expect(report.targets.every(({ handled }) => handled)).toBe(true);
    expect(fs.readFileSync(at(PLAN_FILE), 'utf8')).toBe(PLAN_SKILL);
    for (const [link, source] of [
      ['.claude/skills/reticle-plan', '.agents/skills/reticle-plan'],
      ['.claude/skills/review', '.agents/skills/review'],
      ['.claude/CLAUDE.md', '.agents/AGENTS.md'],
      ['.gemini/GEMINI.md', '.agents/AGENTS.md'],
    ]) {
      expect(fs.readlinkSync(at(link))).toBe(at(source));
    }
    expect(JSON.parse(fs.readFileSync(at('.gemini/config/skills.json'), 'utf8'))).toEqual({
      entries: [at('.agents/skills')],
    });
  });

  it('never brings back a skipped or deleted link, but links new skills', () => {
    const { home, store, env, at, addSkill } = setUp('.claude');
    for (const name of ['kept', 'skipped', 'deleted', 'own']) addSkill(name);
    const link = (name: string) => at(`.claude/skills/${name}`);
    // Made by the user, before Reticle knew about it.
    fs.mkdirSync(at('.claude/skills'));
    fs.symlinkSync(at('.agents/skills/own'), link('own'));
    env.accept([link('kept'), link('deleted')], [at(PLAN_FILE), link('reticle-plan'), link('skipped')]);
    fs.unlinkSync(link('deleted'));
    fs.unlinkSync(link('own'));
    addSkill('new');

    // As after a restart of the daemon.
    const restarted = new EnvManager(home, store);
    expect(restarted.isAccepted).toBe(true);
    expect(restarted.sync().warnings).toEqual([]);
    expect(fs.readdirSync(at('.claude/skills')).sort()).toEqual(['kept', 'new']);
    expect(fs.existsSync(at(PLAN_FILE))).toBe(false);

    restarted.sync([link('skipped')]);
    expect(fs.readdirSync(at('.claude/skills')).sort()).toEqual(['kept', 'new', 'skipped']);
  });

  it('creates a target that is not a skill only when asked', () => {
    const { env, at, write } = setUp('.claude');
    env.accept([], [at(PLAN_FILE), at('.claude/skills/reticle-plan')]);
    write('.agents/AGENTS.md', 'Be brief');
    fs.mkdirSync(at('.gemini'));
    env.sync();
    expect(fs.existsSync(at('.claude/CLAUDE.md'))).toBe(false);
    expect(fs.readdirSync(at('.gemini'))).toEqual([]);
    env.sync([at('.claude/CLAUDE.md')]);
    expect(fs.readFileSync(at('.claude/CLAUDE.md'), 'utf8')).toBe('Be brief');
  });

  it('refuses paths that it did not offer, before it creates anything', () => {
    const { home, env, at } = setUp('.claude');
    const before = snapshot(home);
    for (const other of [at('.bashrc'), at('.claude/skills/../../.bashrc'), '/etc/passwd', '']) {
      expect(() => env.accept([at(PLAN_FILE), other], [])).toThrow(EnvRequestError);
      expect(() => env.accept([], [other])).toThrow(EnvRequestError);
    }
    expect(snapshot(home)).toEqual(before);
    expect(env.getReport().consent).toBeNull();
    env.accept([], []);
    expect(() => env.sync([at('.bashrc')])).toThrow(EnvRequestError);
  });

  it('does not create a link to a skill that the user chose not to install', () => {
    const { env, at, paths } = setUp('.claude');
    const link = at('.claude/skills/reticle-plan');
    const report = env.accept([link], [at(PLAN_FILE)]);
    expect(report.warnings).toEqual([expect.stringContaining('does not exist')]);
    expect(fs.existsSync(at('.claude/skills'))).toBe(false);
    expect(env.sync().warnings).toEqual([]);
    env.sync([at(PLAN_FILE)]);
    env.sync();
    expect(paths('present')).toEqual([PLAN_FILE, '.claude/skills/reticle-plan']);
  });
});

describe('files of the user', () => {
  it('leaves everything that is in the way as it is, and reports it', () => {
    const { home, env, at, write, addSkill } = setUp();
    for (const name of ['folder', 'elsewhere', 'broken']) addSkill(name);
    write('.agents/AGENTS.md', 'Be brief');
    write('.claude/CLAUDE.md', 'mine');
    write('.claude/skills/folder/SKILL.md', 'mine');
    write('elsewhere/SKILL.md', 'mine');
    write('.gemini/GEMINI.md', 'mine');
    write('.gemini/config/skills.json', '{"entries": ["/other"]}');
    fs.symlinkSync(at('elsewhere'), at('.claude/skills/elsewhere'));
    fs.symlinkSync(at('gone'), at('.claude/skills/broken'));
    fs.symlinkSync(at('gone'), at('.claude/skills/unrelated'));
    write(PLAN_FILE, 'mine');
    const before = snapshot(home);

    const all = env.getReport().targets.map((target) => target.path);
    env.accept(all, []);
    const link = `${at('.claude/skills/reticle-plan')} -> ${at('.agents/skills/reticle-plan')}`;
    expect(snapshot(home)).toEqual([...before, link].sort());

    const { warnings, suggestions } = env.sync();
    expect(snapshot(home)).toEqual([...before, link].sort());
    expect(warnings).toEqual([
      expect.stringMatching(/skills\/elsewhere already exists/),
      expect.stringMatching(/skills\/folder already exists/),
      expect.stringMatching(/skills\/broken is a broken link/),
      expect.stringMatching(/skills\/unrelated is a broken link/),
    ]);
    expect(suggestions).toEqual([
      { message: expect.stringContaining('.claude/CLAUDE.md'), snippet: '@~/.agents/AGENTS.md' },
      { message: expect.stringContaining('skills.json'), snippet: expect.stringContaining(at('.agents/skills')) },
      { message: expect.stringContaining('GEMINI.md'), snippet: '@~/.agents/AGENTS.md' },
    ]);
  });

  it('does not write through a broken link to a file', () => {
    const { env, at } = setUp('.agents/skills/reticle-plan', '.gemini/config');
    fs.symlinkSync(at('gone'), at(PLAN_FILE));
    fs.symlinkSync(at('gone'), at('.gemini/config/skills.json'));
    const { warnings } = env.accept([at(PLAN_FILE), at('.gemini/config/skills.json')], []);
    expect(warnings.filter((warning) => warning.includes('something is already there'))).toHaveLength(2);
    expect(warnings.filter((warning) => warning.includes('is a broken link'))).toHaveLength(2);
    expect(fs.existsSync(at('gone'))).toBe(false);
    expect(() => env.saveRule('reticle-plan', 'x', null)).toThrow(EnvConflictError);
    expect(fs.existsSync(at('gone'))).toBe(false);
  });

  it('knows relative links, a linked skills folder, and files that already share', () => {
    const { env, at, write, addSkill, paths } = setUp('.claude/skills');
    addSkill('review');
    write('.agents/AGENTS.md', 'Be brief');
    write('.claude/CLAUDE.md', 'Mine.\n\n@~/.agents/AGENTS.md\n');
    write('.gemini/config/skills.json', '{"entries": ["~/.agents/skills/"]}');
    fs.symlinkSync('../../.agents/skills/review', at('.claude/skills/review'));
    fs.symlinkSync('../.agents/AGENTS.md', at('.gemini/GEMINI.md'));
    expect(paths('missing')).toEqual([PLAN_FILE, '.claude/skills/reticle-plan']);
    expect(env.getReport()).toMatchObject({ warnings: [], suggestions: [] });

    fs.rmSync(at('.claude/skills'), { recursive: true });
    fs.symlinkSync('../.agents/skills', at('.claude/skills'));
    expect(paths('missing')).toEqual([PLAN_FILE]);
  });

  it('installs into a shared folder that a link already points to', () => {
    const { env, at } = setUp('.claude', '.agents');
    fs.symlinkSync('../.agents/skills', at('.claude/skills'));
    const targets = env.getReport().targets.map((target) => target.path);
    expect(env.accept(targets, []).warnings).toEqual([]);
    expect(fs.readdirSync(at('.agents/skills'))).toEqual(['reticle-plan']);
  });

  it('reports the skills that agy also has in one line', () => {
    const { env, write, addSkill } = setUp();
    for (const name of ['a', 'b', 'c']) addSkill(name);
    for (const name of ['a', 'b', 'other']) write(`.gemini/config/skills/${name}/SKILL.md`, 'mine');
    expect(env.getReport().warnings).toEqual([expect.stringMatching(/2 shared skill\(s\): a, b\.$/)]);
  });

  it('offers the shipped Plan skill next to an older one, and never replaces it', () => {
    const { env, at, write } = setUp();
    env.accept([at(PLAN_FILE)], []);
    expect(env.getReport().planSkillUpdate).toBeUndefined();
    expect(env.getRule('reticle-plan')).toMatchObject({ updateAvailable: false, shippedVersion: 1 });

    for (const old of ['# Mine', PLAN_SKILL.replace('version: 1', 'version: 0'), '---\nversion: 9\n---\n']) {
      write(PLAN_FILE, old);
      env.sync();
      expect(env.getReport().planSkillUpdate).toEqual({ shippedVersion: 1, shippedContent: PLAN_SKILL });
      expect(env.getRule('reticle-plan')).toMatchObject({
        content: old,
        updateAvailable: true,
        shippedContent: PLAN_SKILL,
      });
      expect(fs.readFileSync(at(PLAN_FILE), 'utf8')).toBe(old);
    }
    write(PLAN_FILE, PLAN_SKILL.replace('  version: 1', '  author: me\n  version: "2"'));
    expect(env.getReport().planSkillUpdate).toBeUndefined();
  });
});

describe('loadMcpServers', () => {
  const load = (config: unknown) => {
    const { env, write } = setUp();
    write('.agents/mcp.json', typeof config === 'string' ? config : JSON.stringify(config));
    return { ...env.loadMcpServers(), report: env.getReport() };
  };

  it('translates each transport, and fills in secrets in memory only', () => {
    vi.stubEnv('RETICLE_TEST_SECRET', 's3cr$&t');
    const { servers, warnings, report } = load({
      mcpServers: {
        files: { command: 'mcp-files', args: ['${RETICLE_TEST_SECRET}'], env: { KEY: 'a ${RETICLE_TEST_SECRET} b' } },
        plain: { type: 'stdio', command: 'mcp-plain' },
        docs: { url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer ${RETICLE_TEST_SECRET}' } },
        old: { type: 'sse', url: 'http://localhost:1/sse' },
      },
    });
    expect(warnings).toEqual([]);
    expect(servers).toEqual([
      {
        name: 'files',
        command: 'mcp-files',
        args: ['${RETICLE_TEST_SECRET}'],
        env: [{ name: 'KEY', value: 'a s3cr$&t b' }],
      },
      { name: 'plain', command: 'mcp-plain', args: [], env: [] },
      {
        type: 'http',
        name: 'docs',
        url: 'https://docs.example/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer s3cr$&t' }],
      },
      { type: 'sse', name: 'old', url: 'http://localhost:1/sse', headers: [] },
    ]);
    // toEqual() ignores a `type` that is undefined; the adapter might not.
    expect(servers.slice(0, 2).some((server) => 'type' in server)).toBe(false);
    expect(report.mcpServers).toEqual([
      { name: 'files', transport: 'stdio' },
      { name: 'plain', transport: 'stdio' },
      { name: 'docs', transport: 'http' },
      { name: 'old', transport: 'sse' },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/s3cr|Bearer|KEY|docs\.example|mcp-files/);
  });

  it('skips only the entries that it cannot use, without showing their values', () => {
    vi.stubEnv('RETICLE_TOKEN', 'daemon-token');
    vi.stubEnv('RETICLE_TEST_UNSET', undefined);
    const bad = {
      unset: { command: 'x', env: { KEY: 'tok-1 ${RETICLE_TEST_UNSET}' } },
      daemon: { command: 'x', env: { KEY: '${RETICLE_TOKEN}' } },
      number: { command: 'x', env: { PORT: 80 } },
      list: { url: 'https://x.example', headers: ['tok-2'] },
      scheme: { url: 'file:///tok-3' },
      type: { type: 'tok-4', command: 'x' },
      args: { command: 'x', args: 'tok-5' },
      none: {},
      text: 'tok-6',
    };
    const { servers, warnings, report } = load({ mcpServers: { ...bad, good: { command: 'ok' } } });
    expect(servers.map(({ name }) => name)).toEqual(['good']);
    expect(warnings).toHaveLength(Object.keys(bad).length);
    Object.keys(bad).forEach((name, i) => expect(warnings[i]).toContain(`"${name}" is skipped`));
    expect(warnings[0]).toContain('RETICLE_TEST_UNSET is not set');
    expect(warnings.join()).not.toMatch(/tok-|daemon-token/);
    expect(report.warnings).toEqual(warnings);
  });

  it.each([
    ['{"mcpServers": {"a": {"env": {"KEY": tok-secret}}}}', 'is not valid JSON'],
    ['tok-secret', 'is not valid JSON'],
    ['["tok-secret"]', 'must contain an object'],
    ['{"mcpServers": ["tok-secret"]}', 'must contain an object'],
  ])('warns about %s without quoting it', (text, message) => {
    const { servers, warnings, report } = load(text);
    expect(servers).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining(message)]);
    expect(JSON.stringify([warnings, report])).not.toContain('tok-');
  });

  it('shares nothing without a file or without servers', () => {
    expect(setUp().env.loadMcpServers()).toEqual({ servers: [], warnings: [] });
    expect(load({})).toMatchObject({ servers: [], warnings: [] });
  });
});

describe('rules', () => {
  it('creates, changes, and protects a file that changed on disk', () => {
    const { env, at, write } = setUp();
    const empty = env.getRule('instructions');
    expect(empty).toEqual({ content: '', exists: false, revision: null, path: at('.agents/AGENTS.md') });
    const first = env.saveRule('instructions', 'one\n', null);
    expect(first).toEqual({ ...empty, content: 'one\n', exists: true, revision: expect.any(String) });
    const second = env.saveRule('instructions', 'two\n', first.revision);
    expect(second.revision).not.toBe(first.revision);

    write('.agents/AGENTS.md', 'from my editor');
    for (const revision of [second.revision, null]) {
      expect(() => env.saveRule('instructions', 'three', revision)).toThrow(EnvConflictError);
    }
    fs.unlinkSync(at('.agents/AGENTS.md'));
    expect(() => env.saveRule('instructions', 'three', second.revision)).toThrow(EnvConflictError);
    expect(fs.readdirSync(at('.agents'))).toEqual([]);
  });

  it('saves through a link into a dotfiles repository, and keeps the permissions', () => {
    const { env, at, write } = setUp('.agents');
    write('dotfiles/AGENTS.md', 'old');
    fs.chmodSync(at('dotfiles/AGENTS.md'), 0o640);
    fs.symlinkSync('../dotfiles/AGENTS.md', at('.agents/AGENTS.md'));
    env.saveRule('instructions', 'new', env.getRule('instructions').revision);

    expect(fs.readlinkSync(at('.agents/AGENTS.md'))).toBe('../dotfiles/AGENTS.md');
    expect(fs.readFileSync(at('dotfiles/AGENTS.md'), 'utf8')).toBe('new');
    expect(fs.statSync(at('dotfiles/AGENTS.md')).mode & 0o777).toBe(0o640);
    fs.chmodSync(at('dotfiles/AGENTS.md'), 0o440);
    expect(() => env.saveRule('instructions', 'newer', env.getRule('instructions').revision)).toThrow('EACCES');
    expect(fs.readFileSync(at('dotfiles/AGENTS.md'), 'utf8')).toBe('new');
    // No temporary file is left.
    expect(fs.readdirSync(at('dotfiles'))).toEqual(['AGENTS.md']);
  });

  it('refuses any other name, and a file that is not text', () => {
    const { env, at } = setUp('.agents');
    for (const name of ['../mcp.json', 'AGENTS.md', '__proto__', 'toString', '']) {
      expect(() => env.getRule(name)).toThrow(EnvRequestError);
      expect(() => env.saveRule(name, 'x', null)).toThrow(EnvRequestError);
    }
    fs.writeFileSync(at('.agents/AGENTS.md'), Buffer.from([0xff, 0xfe, 0x41, 0x00]));
    expect(() => env.getRule('instructions')).toThrow('is not UTF-8 text');
  });
});
