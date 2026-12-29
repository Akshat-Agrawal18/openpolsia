// Keeps the computer from sleeping while the phone link is running. Nothing is changed in your settings.
import { spawn } from 'node:child_process';

export function keepAwake(pid = process.pid) {
  const windows = [
    '$p = Add-Type -Name Power -Namespace Phone -PassThru -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);\'',
    '[void]$p::SetThreadExecutionState(2147483649)', // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    `Wait-Process -Id ${pid}`,
  ].join('; ');
  const [cmd, args] = process.platform === 'win32' ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', windows]]
    : process.platform === 'darwin' ? ['caffeinate', ['-i', '-s', '-w', String(pid)]]
      : ['systemd-inhibit', ['--what=idle:sleep', '--who=phone-link', '--why=Phone is connected', 'tail', `--pid=${pid}`, '-f', '/dev/null']];
  const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // best effort
  child.unref();
  return () => child.kill();
}
