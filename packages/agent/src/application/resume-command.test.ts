import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeCommand } from './resume-command';

// The line runs under sh whatever tmux's default-shell is (fish has neither `$?` nor `{ }`).
const viaSh = (line: string) => `exec /bin/sh -c '${line.replaceAll("'", "'\\''")}'`;

describe('resumeCommand', () => {
  it('returns the command unchanged when there is no session id', () => {
    expect(resumeCommand('claude --model opus', undefined)).toBe('claude --model opus');
  });

  it('appends --resume with the session id, preserving existing flags', () => {
    expect(resumeCommand('claude --model opus', 'abc-123')).toBe(
      viaSh('claude --model opus --resume abc-123 || { [ $? -ge 128 ] || exec claude --model opus; }'),
    );
  });

  // tarfa spawn stores a child's name and its orchestrator hook as plain flags; unparking must
  // keep both, or the resumed child asks the user again.
  it("keeps a spawned child's --name and --settings on both arms", () => {
    const base =
      "claude --model 'opus[1m]' --name perch-a1b2c3 --settings /h/.tarfa/spawn/perch-a1b2c3.settings.json";
    expect(resumeCommand(base, 'abc-123')).toBe(viaSh(`${base} --resume abc-123 || { [ $? -ge 128 ] || exec ${base}; }`));
  });

  it('falls back to the original command so a stale session id cannot destroy the workspace', () => {
    expect(resumeCommand('claude', 'abc-123')).toBe(viaSh('claude --resume abc-123 || { [ $? -ge 128 ] || exec claude; }'));
  });

  it('replaces an existing --resume value rather than appending a second one', () => {
    expect(resumeCommand('claude --resume old-id --model opus', 'new-id')).toBe(
      viaSh('claude --model opus --resume new-id || { [ $? -ge 128 ] || exec claude --model opus; }'),
    );
  });

  it("keeps the model's shell quoting intact on both arms", () => {
    // The PWA quotes the model (`opus[1m]` is a glob under the login shell tmux runs this
    // through). Rebuilding the command must not drop those quotes, or unparking dies where
    // creating worked.
    expect(resumeCommand("claude --model 'opus[1m]'", 'abc-123')).toBe(
      viaSh("claude --model 'opus[1m]' --resume abc-123 || { [ $? -ge 128 ] || exec claude --model 'opus[1m]'; }"),
    );
  });

  it('leaves a non-Claude command untouched when there is no session id', () => {
    expect(resumeCommand('zsh', undefined)).toBe('zsh');
  });

  it('returns an empty command unchanged even with a session id, rather than emitting a malformed resume string', () => {
    expect(resumeCommand('', 'sess-1')).toBe('');
  });

  it('returns a whitespace-only command unchanged even with a session id', () => {
    expect(resumeCommand('   ', 'sess-1')).toBe('   ');
  });

  // An agent that predates storedCommand on unpark recorded the whole resume string as
  // `@tarfa_command`; parking such a workspace again must not run a fresh session first.
  it('unwraps a command that is already a resume string', () => {
    const base = "claude --model 'opus[1m]'";
    expect(resumeCommand(`${base} --resume old || exec ${base}`, 'new')).toBe(
      viaSh(`${base} --resume new || { [ $? -ge 128 ] || exec ${base}; }`),
    );
  });

  it('keeps a command whose || tail is not its own fallback', () => {
    expect(resumeCommand('claude || exec bash', 's')).toBe(viaSh('claude || exec bash --resume s || { [ $? -ge 128 ] || exec claude || exec bash; }'));
  });

  it('unwraps its own resume string, so parking a resumed workspace again resumes the new id', () => {
    const base = "claude --model 'opus[1m]'";
    expect(resumeCommand(resumeCommand(base, 'old'), 'new')).toBe(resumeCommand(base, 'new'));
  });

  // The fallback is for a stale id, which Claude reports by exiting with an error. A session
  // killed by a signal (the kernel's out-of-memory killer sends SIGKILL) must end, so the
  // workspace is logged as ended and can be resumed again, instead of a blank conversation
  // starting in its place.
  describe.each(['sh', 'zsh'])('through %s', (shell) => {
    const available = spawnSync(shell, ['-c', 'true']).status === 0;
    const fake = () => {
      const dir = mkdtempSync(join(tmpdir(), 'resume-'));
      const path = join(dir, 'fake-claude');
      writeFileSync(path, '#!/bin/sh\ncase " $* " in *" --resume killed "*) kill -9 $$ ;; *" --resume "*) exit 1 ;; esac\necho fresh "$@"\n');
      chmodSync(path, 0o755);
      return path;
    };

    it.skipIf(!available)('falls back to a fresh session when --resume fails with an error', () => {
      expect(execFileSync(shell, ['-c', resumeCommand(fake(), 'stale')], { encoding: 'utf8' })).toBe('fresh\n');
    });

    it.skipIf(!available)("keeps the model's quoting through the sh wrapper", () => {
      expect(execFileSync(shell, ['-c', resumeCommand(`${fake()} --model 'opus[1m]'`, 'stale')], { encoding: 'utf8' })).toBe('fresh --model opus[1m]\n');
    });

    it.skipIf(!available)('does not fall back when a signal killed the resumed session', () => {
      const run = spawnSync(shell, ['-c', resumeCommand(fake(), 'killed')], { encoding: 'utf8' });
      expect(run.stdout).toBe('');
    });
  });
});
