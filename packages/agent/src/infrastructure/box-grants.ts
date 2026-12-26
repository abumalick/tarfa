import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { giveGrant, boxRole, grantExpiry, grantsOfBox, ROLES_DIR } from '@tarfa/box/role';
import { boxPaths } from '@tarfa/box/vm';
import { grantRequestSchema } from '@tarfa/contracts';
import type { BoxGrantsPort, GrantRequestLogPort, GrantRequestRecord, GrantRun } from '../application/box-grant-requests';

const BOX_FILE = /^[a-z0-9][a-z0-9-]*$/;
// The grant log keeps up to 1 MiB of each run's input; the phone is sent a preview, so a box
// cannot make the history too big to cross the phone's session.
export const RUN_STDIN_PREVIEW_CHARS = 2000;

function jsonLines(file: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    if (!line) return [];
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });
}

function preview(stdin: string): string {
  return stdin.length > RUN_STDIN_PREVIEW_CHARS ? `${stdin.slice(0, RUN_STDIN_PREVIEW_CHARS)}…` : stdin;
}

/** The box package's role records and grants on this host (packages/box README, "Grants"). */
export class HostBoxGrants implements BoxGrantsPort {
  constructor(
    private readonly warn: (message: string) => void,
    private readonly rolesDir = ROLES_DIR,
    private readonly paths: { boxRolesDir: string; grantsDir: string; grantLogDir: string } = boxPaths(),
  ) {}

  offers(box: string): ReturnType<BoxGrantsPort['offers']> {
    const dirs = { rolesDir: this.rolesDir, recordsDir: this.paths.boxRolesDir };
    const role = boxRole(dirs.recordsDir, box);
    if (role === undefined) return { grants: {} };
    const grants = grantsOfBox(dirs, box, this.warn);
    const now = new Date();
    return {
      role,
      grants: Object.fromEntries(
        Object.entries(grants).map(([name, g]) => {
          const expires = grantExpiry(this.paths.grantsDir, box, name);
          // The host adds the key, the port and the options; the box names only the target and the command.
          const use = g.verbs.length === 1 ? `ssh ${g.user}@${g.host} ${g.verbs[0]} <args>` : `ssh ${g.user}@${g.host} <verb> <args>, <verb> one of ${g.verbs.join(', ')}`;
          return [name, { label: g.label, maxMinutes: g.maxMinutes, use, ...(expires && expires > now ? { until: expires.toISOString() } : {}) }];
        }),
      ),
    };
  }

  async give(box: string, grant: string, minutes: number): Promise<Date> {
    const given = await giveGrant({ rolesDir: this.rolesDir, recordsDir: this.paths.boxRolesDir, grantsDir: this.paths.grantsDir }, box, grant, minutes, new Date());
    return given.expires;
  }

  /** Each `start` line of the box's grant log, with the code of the first `done` of the same grant after it. */
  runs(box: string): GrantRun[] {
    if (!BOX_FILE.test(box)) return [];
    const runs: GrantRun[] = [];
    const open = new Map<string, GrantRun[]>();
    for (const line of jsonLines(join(this.paths.grantLogDir, `${box}.jsonl`))) {
      const l = line as { event?: unknown; time?: unknown; grant?: unknown; command?: unknown; stdin?: unknown; code?: unknown };
      if (typeof l.time !== 'string' || typeof l.grant !== 'string') continue;
      if (l.event === 'start' && Array.isArray(l.command)) {
        const run: GrantRun = { at: l.time, grant: l.grant, command: l.command.map(String), ...(typeof l.stdin === 'string' ? { stdin: preview(l.stdin) } : {}) };
        runs.push(run);
        open.set(l.grant, [...(open.get(l.grant) ?? []), run]);
      } else if (l.event === 'done') {
        const run = open.get(l.grant)?.shift();
        if (run) run.code = typeof l.code === 'number' ? l.code : null;
      }
    }
    return runs;
  }
}

function isRecord(r: unknown): r is GrantRequestRecord {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as Record<string, unknown>;
  if (o.event === 'closed') return typeof o.workspaceId === 'string' && typeof o.at === 'string';
  if (o.event === 'decided') return typeof o.id === 'string' && typeof o.at === 'string' && typeof o.outcome === 'string';
  return o.event === 'asked' && grantRequestSchema.safeParse(o).success;
}

/** One JSON-lines file per box under `dir` (`grant-requests/<box>.jsonl`). */
export class FileGrantRequestLog implements GrantRequestLogPort {
  constructor(private readonly dir: string = boxPaths().grantRequestsDir) {}

  append(box: string, record: GrantRequestRecord): void {
    if (!BOX_FILE.test(box)) throw new Error(`not a box name: ${box}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(this.dir, `${box}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  read(): { box: string; record: GrantRequestRecord }[] {
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch {
      return [];
    }
    return files
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => {
        const box = f.slice(0, -'.jsonl'.length);
        return jsonLines(join(this.dir, f))
          .filter(isRecord)
          .map((record) => ({ box, record }));
      });
  }
}
