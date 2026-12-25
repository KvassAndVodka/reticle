import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';
import type { SessionStore } from './store.ts';
import type { EnvReport, EnvTarget, Rule, RuleName } from './types.ts';

/** The request names something that does not exist here. */
export class EnvRequestError extends Error {}
/** The request does not fit the current state: no consent yet, or a file that changed on disk. */
export class EnvConflictError extends Error {}

const CONSENT_KEY = 'env-consent';
const CONSENT_VERSION = 1;
const PLAN_SKILL_NAME = 'reticle-plan';
const INSTRUCTIONS_IMPORT = '@~/.agents/AGENTS.md';

/** Increase `metadata.version` with every change, so that users hear about it. */
export const PLAN_SKILL = `---
name: reticle-plan
description: Write a Plan that a person can review in a few minutes. Use it in plan mode, and whenever the user asks for a plan before code changes.
metadata:
  version: 1
---

# Write a Plan

The reader decides from this Plan whether you can start. Write it in Markdown, in this order:

1. **Summary**: two to four sentences in plain language. Say what changes for the user and why. Do not use names from the code here.
2. **Key decisions**: one bullet for each decision that the reader could make differently. Name your choice, then give its trade-off in one or two lines.
3. **Steps**: a numbered list, in the order of the work. Name the files that each step changes, and how you check the result.
4. **Diagram**: one \`\`\`mermaid block that shows the flow or the parts that change. Use a flowchart or a sequence diagram with at most 12 nodes.

Leave out everything that does not help the reader to decide. If something is unclear, ask before you write the Plan.
`;

interface Consent {
  decision: 'accepted' | 'declined';
  consentVersion: number;
  /** Paths of targets, see `EnvTarget.handled`. */
  handledTargets: string[];
}

type UnhandledTarget = EnvTarget extends infer T ? (T extends unknown ? Omit<T, 'handled'> : never) : never;

/** The version in the frontmatter of a skill, or 0 when it has none. */
function skillVersion(content: string): number {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const version = frontmatter.match(/^metadata:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+version:[ \t]*["']?(\d+)/m)?.[1];
  return Number(version ?? 0);
}

/** Something is at `file`, also when it is a broken link. */
function isTaken(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    // Not there, below something that is not a folder, or not readable: creating it reports why.
    return false;
  }
}
const isBrokenLink = (file: string) => isTaken(file) && !fs.existsSync(file);
const errorCode = (err: unknown) => (err as NodeJS.ErrnoException).code;

function realPath(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

function isSamePlace(a: string, b: string): boolean {
  const real = realPath(a);
  return real !== undefined && real === realPath(b);
}

/** Sorted names in a folder. Empty when it cannot be read. */
function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function fileStatus(file: string): EnvTarget['status'] {
  if (fs.existsSync(file)) return 'present';
  return isTaken(file) ? 'blocked' : 'missing';
}

function linkStatus(link: string, source: string): EnvTarget['status'] {
  // The whole folder can be a link to the shared one.
  const isSharedFolder =
    path.basename(link) === path.basename(source) && isSamePlace(path.dirname(link), path.dirname(source));
  if (isSharedFolder) return 'present';
  if (!isTaken(link)) return 'missing';
  return isSamePlace(link, source) ? 'present' : 'blocked';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Why an entry of `mcp.json` cannot be used. The message must never contain a value from it. */
class McpEntryError extends Error {}

/** `env` or `headers` of an MCP server, with each `${VAR}` replaced. */
function expandValues(values: unknown = {}, field: string): Array<{ name: string; value: string }> {
  if (!isRecord(values)) throw new McpEntryError(`${field} must be an object`);
  return Object.entries(values).map(([name, value]) => {
    if (typeof value !== 'string') throw new McpEntryError(`every value in ${field} must be a string`);
    const expanded = value.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, variable: string) => {
      // The daemon hides its own token from every Harness.
      const replacement = variable === 'RETICLE_TOKEN' ? undefined : process.env[variable];
      if (replacement === undefined) throw new McpEntryError(`the environment variable ${variable} is not set`);
      return replacement;
    });
    return { name, value: expanded };
  });
}

function parseMcpServer(name: string, entry: unknown): McpServer {
  if (!isRecord(entry)) throw new McpEntryError('it must be an object');
  const { type = entry.url === undefined ? 'stdio' : 'http', command, args = [], url } = entry;
  if (type === 'http' || type === 'sse') {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
      throw new McpEntryError('url must be an HTTP URL');
    }
    return { type, name, url, headers: expandValues(entry.headers, 'headers') };
  }
  if (type !== 'stdio') throw new McpEntryError('type must be "stdio", "http" or "sse"');
  if (typeof command !== 'string' || !command) throw new McpEntryError('command must be a non-empty string');
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new McpEntryError('args must be an array of strings');
  }
  // Without `type`: claude-agent-acp silently drops servers with `type: 'stdio'`.
  return { name, command, args, env: expandValues(entry.env, 'env') };
}

/**
 * Shares one environment, `~/.agents`, with every Harness: skills, instructions and MCP servers.
 *
 * It only ever creates what is missing. symlink() and the `wx` flag guarantee that, because they
 * fail when something is already there; each status is for the user to read. Only saveRule() changes
 * a file, and only the two that the user can edit in Reticle.
 */
export class EnvManager {
  private readonly homeDir: string;
  private readonly store: SessionStore;
  private readonly skillsDir: string;
  private readonly mcpPath: string;
  private readonly rulePaths: Record<RuleName, string>;

  /** `homeDir` has no default, so that no test can reach the real one by accident. */
  constructor(homeDir: string, store: SessionStore) {
    this.homeDir = homeDir;
    this.store = store;
    const agentsDir = path.join(homeDir, '.agents');
    this.skillsDir = path.join(agentsDir, 'skills');
    this.mcpPath = path.join(agentsDir, 'mcp.json');
    this.rulePaths = {
      instructions: path.join(agentsDir, 'AGENTS.md'),
      [PLAN_SKILL_NAME]: path.join(this.skillsDir, PLAN_SKILL_NAME, 'SKILL.md'),
    };
  }

  get isAccepted(): boolean {
    return this.readConsent()?.decision === 'accepted';
  }

  /** Changes nothing on disk. */
  getReport(): EnvReport {
    return this.report([]);
  }

  /** Create the targets in `accept`, and never offer to create those in `skip` on its own. */
  accept(accept: string[], skip: string[]): EnvReport {
    const targets = this.requireTargets([...accept, ...skip]);
    const problems = this.create(targets.filter((target) => accept.includes(target.path)));
    this.saveConsent('accepted', skip);
    return this.report(problems);
  }

  decline(): EnvReport {
    this.saveConsent('declined');
    return this.report([]);
  }

  /** Link the skills that are new since the last time, and create the targets in `requested`. */
  sync(requested: string[] = []): EnvReport {
    if (!this.isAccepted) throw new EnvConflictError('Accept the shared environment before you sync it');
    const problems = this.create(
      this.requireTargets(requested).filter(
        (target) =>
          requested.includes(target.path) ||
          (target.kind === 'skill-link' &&
            target.status === 'missing' &&
            !target.handled &&
            fs.existsSync(target.source)),
      ),
    );
    this.saveConsent('accepted');
    return this.report(problems);
  }

  /**
   * The servers in `~/.agents/mcp.json`, with secrets from the environment filled in. Pass them to a
   * Harness only: they must not reach the disk, the log or the UI. The warnings are safe to show.
   */
  loadMcpServers(): { servers: McpServer[]; warnings: string[] } {
    let text: string;
    try {
      text = fs.readFileSync(this.mcpPath, 'utf8');
    } catch (err) {
      const isMissing = errorCode(err) === 'ENOENT';
      return { servers: [], warnings: isMissing ? [] : [`Could not read ${this.mcpPath}: ${errorCode(err)}`] };
    }
    let entries: unknown;
    try {
      const config: unknown = JSON.parse(text);
      entries = isRecord(config) ? (config.mcpServers ?? {}) : undefined;
    } catch {
      // Not the message of the error: it quotes the file, which can hold tokens.
      return { servers: [], warnings: [`${this.mcpPath} is not valid JSON, so no MCP server is shared.`] };
    }
    if (!isRecord(entries)) {
      return { servers: [], warnings: [`${this.mcpPath} must contain an object "mcpServers".`] };
    }

    const servers: McpServer[] = [];
    const warnings: string[] = [];
    for (const [name, entry] of Object.entries(entries)) {
      try {
        servers.push(parseMcpServer(name, entry));
      } catch (err) {
        if (!(err instanceof McpEntryError)) throw err;
        warnings.push(`MCP server "${name}" is skipped: ${err.message}.`);
      }
    }
    return { servers, warnings };
  }

  getRule(name: string): Rule {
    const file = this.rulePath(name);
    let bytes: Buffer | undefined;
    try {
      bytes = fs.readFileSync(file);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    // Saving it as text would destroy it.
    if (bytes && !isUtf8(bytes)) throw new Error(`${file} is not UTF-8 text`);
    const content = bytes?.toString('utf8') ?? '';
    const rule: Rule = {
      content,
      exists: bytes !== undefined,
      revision: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
      path: file,
    };
    if (name !== PLAN_SKILL_NAME) return rule;
    const shippedVersion = skillVersion(PLAN_SKILL);
    return {
      ...rule,
      shippedVersion,
      shippedContent: PLAN_SKILL,
      updateAvailable: rule.exists && skillVersion(content) < shippedVersion,
    };
  }

  /** Save a rule, unless the file is no longer the `expectedRevision` that the user edited. */
  saveRule(name: string, content: string, expectedRevision: string | null): Rule {
    const { path: file, revision, exists } = this.getRule(name);
    if (isBrokenLink(file)) throw new EnvConflictError(`${file} is a broken link. Repair it first.`);
    const changed = new EnvConflictError(`${file} changed on disk since you opened it`);
    if (revision !== expectedRevision) throw changed;

    if (!exists) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(file, content, { flag: 'wx' });
      } catch (err) {
        throw errorCode(err) === 'EEXIST' ? changed : err;
      }
      return this.getRule(name);
    }

    // The real file, so that the rename does not replace a link into a dotfiles repository.
    const realFile = fs.realpathSync(file);
    // A rename also replaces a file that the user made read-only.
    fs.accessSync(realFile, fs.constants.W_OK);
    const temp = `${realFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true });
      fs.chmodSync(temp, fs.statSync(realFile).mode & 0o777);
      fs.renameSync(temp, realFile);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return this.getRule(name);
  }

  private rulePath(name: string): string {
    if (!Object.hasOwn(this.rulePaths, name)) {
      throw new EnvRequestError('The rule must be "instructions" or "reticle-plan"');
    }
    return this.rulePaths[name as RuleName];
  }

  private readConsent(): Consent | undefined {
    const json = this.store.getSetting(CONSENT_KEY);
    const consent = json === undefined ? undefined : (JSON.parse(json) as Consent);
    return consent?.consentVersion === CONSENT_VERSION ? consent : undefined;
  }

  /** What is present now is handled too: when the user deletes it later, it must not come back. */
  private saveConsent(decision: Consent['decision'], skipped: string[] = []): void {
    const present = this.targets().filter(({ status }) => status === 'present');
    const handled = new Set([
      ...(this.readConsent()?.handledTargets ?? []),
      ...skipped,
      ...present.map((target) => target.path),
    ]);
    const consent: Consent = { decision, consentVersion: CONSENT_VERSION, handledTargets: [...handled] };
    this.store.setSetting(CONSENT_KEY, JSON.stringify(consent));
  }

  /** All targets. Rejects `paths` that are not among them, so that no request can choose a path. */
  private requireTargets(paths: string[]): EnvTarget[] {
    const targets = this.targets();
    const unknown = paths.find((each) => !targets.some((target) => target.path === each));
    if (unknown !== undefined) throw new EnvRequestError(`Reticle did not offer to create ${unknown}`);
    return targets;
  }

  /** Everything that Reticle would create on this computer. Files come before the links to them. */
  private targets(): EnvTarget[] {
    const planSkill = this.rulePaths[PLAN_SKILL_NAME];
    const targets: UnhandledTarget[] = [
      { path: planSkill, kind: 'file', content: PLAN_SKILL, status: fileStatus(planSkill) },
    ];
    const addInstructionsLink = (harness: string, link: string) => {
      const source = this.rulePaths.instructions;
      // The user's own file can import the shared one.
      const status = this.importsInstructions(link) ? 'present' : linkStatus(link, source);
      targets.push({ path: link, harness, kind: 'link', source, status });
    };

    const claudeDir = path.join(this.homeDir, '.claude');
    if (fs.existsSync(claudeDir)) {
      for (const name of [...new Set([...this.skillNames(), PLAN_SKILL_NAME])].sort()) {
        const link = path.join(claudeDir, 'skills', name);
        const source = path.join(this.skillsDir, name);
        const status = linkStatus(link, source);
        targets.push({ path: link, harness: 'Claude Code', kind: 'skill-link', source, status });
      }
      addInstructionsLink('Claude Code', path.join(claudeDir, 'CLAUDE.md'));
    }

    const geminiDir = path.join(this.homeDir, '.gemini');
    if (fs.existsSync(geminiDir)) {
      const agySkills = path.join(geminiDir, 'config', 'skills.json');
      targets.push({
        path: agySkills,
        harness: 'agy',
        kind: 'file',
        content: this.agySkillsContent(),
        status: this.agySkillsStatus(agySkills),
      });
      addInstructionsLink('agy', path.join(geminiDir, 'GEMINI.md'));
    }

    const handled = new Set(this.readConsent()?.handledTargets);
    return targets
      .filter(({ kind, status }) => {
        // Without shared instructions, there is nothing to link to yet.
        return kind !== 'link' || status !== 'missing' || fs.existsSync(this.rulePaths.instructions);
      })
      .map((target) => ({ ...target, handled: handled.has(target.path) }));
  }

  private importsInstructions(file: string): boolean {
    const text = readText(file);
    return text.includes(INSTRUCTIONS_IMPORT) || text.includes(`@${this.rulePaths.instructions}`);
  }

  private skillNames(): string[] {
    return list(this.skillsDir).filter((name) => fs.existsSync(path.join(this.skillsDir, name, 'SKILL.md')));
  }

  private agySkillsContent(): string {
    return `${JSON.stringify({ entries: [this.skillsDir] }, null, 2)}\n`;
  }

  private agySkillsStatus(file: string): EnvTarget['status'] {
    const status = fileStatus(file);
    if (status !== 'present') return status;
    try {
      const { entries } = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: unknown[] };
      const isShared = entries.some((entry) => {
        const dir = isRecord(entry) ? entry.path : entry;
        if (typeof dir !== 'string') return false;
        const absolute = path.resolve(path.dirname(file), dir.replace(/^~(?=\/|$)/, () => this.homeDir));
        return absolute === this.skillsDir || isSamePlace(absolute, this.skillsDir);
      });
      return isShared ? 'present' : 'blocked';
    } catch {
      return 'blocked';
    }
  }

  /** Returns what went wrong, for the user. */
  private create(targets: EnvTarget[]): string[] {
    const problems: string[] = [];
    for (const target of targets) {
      if (target.status === 'present') continue;
      // An earlier target can be the start of a shared folder that this link is in.
      if (target.kind !== 'file' && linkStatus(target.path, target.source) === 'present') continue;
      try {
        if (target.kind !== 'file' && !fs.existsSync(target.source)) {
          throw new Error(`${target.source} does not exist`);
        }
        fs.mkdirSync(path.dirname(target.path), { recursive: true });
        if (target.kind === 'file') fs.writeFileSync(target.path, target.content, { flag: 'wx' });
        else fs.symlinkSync(target.source, target.path);
      } catch (err) {
        const reason = errorCode(err) === 'EEXIST' ? 'something is already there' : (err as Error).message;
        problems.push(`Could not create ${target.path}: ${reason}`);
      }
    }
    return problems;
  }

  private report(problems: string[]): EnvReport {
    const targets = this.targets();
    const { servers, warnings: mcpWarnings } = this.loadMcpServers();
    const planSkill = this.rulePaths[PLAN_SKILL_NAME];
    const shippedVersion = skillVersion(PLAN_SKILL);
    const isOutdated = fs.existsSync(planSkill) && skillVersion(readText(planSkill)) < shippedVersion;
    return {
      consent: this.readConsent()?.decision ?? null,
      targets,
      warnings: [...problems, ...this.findCollisions(targets), ...this.findBrokenLinks(), ...mcpWarnings],
      suggestions: this.suggest(targets),
      mcpServers: servers.map((server) => ({
        name: server.name,
        transport: 'type' in server ? server.type : 'stdio',
      })),
      ...(isOutdated && { planSkillUpdate: { shippedVersion, shippedContent: PLAN_SKILL } }),
    };
  }

  private findCollisions(targets: EnvTarget[]): string[] {
    const collisions = targets
      .filter(({ kind, status, path: link }) => kind === 'skill-link' && status === 'blocked' && !isBrokenLink(link))
      .map(({ path: link }) => `${link} already exists, so the shared skill with that name is not linked there.`);
    // One line for all: agy itself decides which one wins, and it can be many.
    const agyDir = path.join(this.homeDir, '.gemini', 'config', 'skills');
    const overlaps = this.skillNames().filter((name) => {
      const own = path.join(agyDir, name);
      return fs.existsSync(own) && !isSamePlace(own, path.join(this.skillsDir, name));
    });
    if (overlaps.length > 0) {
      collisions.push(`${agyDir} has its own version of ${overlaps.length} shared skill(s): ${overlaps.join(', ')}.`);
    }
    return collisions;
  }

  private findBrokenLinks(): string[] {
    const claudeDir = path.join(this.homeDir, '.claude');
    const claudeSkills = path.join(claudeDir, 'skills');
    const geminiDir = path.join(this.homeDir, '.gemini');
    return [
      this.rulePaths.instructions,
      this.mcpPath,
      this.skillsDir,
      ...list(this.skillsDir).flatMap((name) => [
        path.join(this.skillsDir, name),
        path.join(this.skillsDir, name, 'SKILL.md'),
      ]),
      path.join(claudeDir, 'CLAUDE.md'),
      claudeSkills,
      ...list(claudeSkills).map((name) => path.join(claudeSkills, name)),
      path.join(geminiDir, 'GEMINI.md'),
      path.join(geminiDir, 'config', 'skills.json'),
    ]
      .filter(isBrokenLink)
      .map((link) => `${link} is a broken link. Reticle does not repair or replace it.`);
  }

  /** For files of the user that are in the way: what to add to them by hand. */
  private suggest(targets: EnvTarget[]): EnvReport['suggestions'] {
    return targets.flatMap(({ path: file, harness, kind, status }) => {
      if (status !== 'blocked' || kind === 'skill-link' || isBrokenLink(file)) return [];
      const [shared, part, snippet] =
        kind === 'file' ? ['skills', 'entry', this.agySkillsContent()] : ['instructions', 'line', INSTRUCTIONS_IMPORT];
      const message = `${file} is yours, so Reticle does not edit it. To share your ${shared} with ${harness}, add this ${part}:`;
      return [{ message, snippet }];
    });
  }
}
