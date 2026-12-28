import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { Notifier } from '../src/notifier.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const exec = vi.fn(async () => {});
const chimeFile = '/tmp/clockwork-test.wav';

beforeEach(() => {
  vi.resetAllMocks();
});

it('contains a late chime launch error after the notification was delivered (S-43)', async () => {
  const player = new EventEmitter();
  vi.mocked(spawn).mockReturnValue(player as ReturnType<typeof spawn>);
  const notifier = new Notifier({ exec, chimeFile });

  await expect(notifier.send('Clockwork', 'Completed')).resolves.toBe(true);
  expect(spawn).toHaveBeenCalledWith('/usr/bin/afplay', ['-v', '0.6', chimeFile], { stdio: 'ignore' });
  // Node reports spawn failures through the child after spawn() returns.
  expect(() => player.emit('error', new Error('spawn /usr/bin/afplay EACCES'))).not.toThrow();
});

it('keeps a silent notification silent', async () => {
  const notifier = new Notifier({ exec, chimeFile, soundMode: 'none' });
  await expect(notifier.send('Clockwork', 'Completed')).resolves.toBe(true);
  expect(exec).toHaveBeenCalledTimes(1);
  expect(spawn).not.toHaveBeenCalled();
});

it('does not play a chime if notification delivery throws', async () => {
  exec.mockRejectedValueOnce(new Error('notification unavailable'));
  const notifier = new Notifier({ exec, chimeFile });
  await expect(notifier.send('Clockwork', 'Completed')).resolves.toBe(false);
  expect(spawn).not.toHaveBeenCalled();
});
