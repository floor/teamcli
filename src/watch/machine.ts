import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { execText, type ChildOptions } from '../child.ts';
import type { TeamFile } from '../file/types.ts';
import { hostedCommit } from '../host/request-scope.ts';

// The OS's own memory-pressure level, where it offers one: macOS's kernel level, and Linux's PSI
// stalls mapped to the same three names.
export type MemoryPressure = 'normal' | 'warn' | 'critical';

// The machine's figures, each null when it can't be read here: a figure that isn't read is never
// reported as fine or as bad.
export type Machine = {
  loadPerCore: number | null;
  memoryFree: number | null;   // percent
  diskFree: number | null;     // bytes, on the project's volume
  swapTotal: number | null;    // bytes; null when the machine has no swap
  swapFree: number | null;     // bytes; null when the machine has no swap
  swapUsed: number | null;     // bytes
  // The OS's level; null when this platform or this machine has no readable signal. Older
  // readings omit it, and an omitted level is unread too, never normal.
  pressure?: MemoryPressure | null;
  // The share of a short sampled window the processors spent idle, in percent. The load average
  // counts processes that wait on no CPU (idle shells, helpers) — measured on this Mac
  // 2026-12-13: `sysctl -n vm.loadavg` read 52.23 on 10 cores while `ps -axo stat` counted 1645
  // processes in state S against 18 in R and this sample read 52% idle — so the launch gate
  // refuses on load only when this sample says the CPU is actually busy. Null or omitted is
  // unread, and an unread figure never counts as fine.
  cpuIdle?: number | null;
};

/** The shape with every figure unread: a pass whose budget did not reach the machine reads
 *  this, never a zero and never "fine". */
export function unreadMachine(): Machine {
  return { loadPerCore: null, memoryFree: null, diskFree: null, swapTotal: null, swapFree: null, swapUsed: null, pressure: null, cpuIdle: null };
}

function command(name: string, args: string[]): string | null {
  try {
    hostedCommit('node:child_process.execFileSync');
    return execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  } catch {
    return null;
  }
}

async function commandAsync(name: string, args: string[], options: ChildOptions): Promise<string | null> {
  try {
    hostedCommit('runner.execText');
    return await execText(name, args, options);
  } catch {
    return null;
  }
}

// "total = 24576.00M  used = 23261.25M  free = 1314.75M", as macOS's vm.swapusage prints it.
export function parseSwapUsage(text: string): { total: number; used: number; free: number } | null {
  const read = (name: string) => {
    const match = new RegExp(`${name} = ([0-9.]+)([KMG])`).exec(text);
    if (!match) return null;
    return Number(match[1]) * ({ K: 1024, M: 1024 ** 2, G: 1024 ** 3 } as Record<string, number>)[match[2] as string]!;
  };
  const total = read('total');
  const used = read('used');
  const free = read('free');
  return total === null || used === null || free === null ? null : { total, used, free };
}

// "System-wide memory free percentage: 44%", the last line of macOS's memory_pressure.
export function parseMemoryPressure(text: string): number | null {
  const match = /free percentage:\s*([0-9]+)%/.exec(text);
  return match ? Number(match[1]) : null;
}

// "1", as `sysctl -n kern.memorystatus_vm_pressure_level` prints macOS's kernel level: 1 normal,
// 2 warning, 4 critical (the NOTE_MEMORYSTATUS_PRESSURE flags XNU's handler returns). Any other
// value is a level this code doesn't know; an unknown level is unread, never normal.
export function parseVmPressureLevel(text: string): MemoryPressure | null {
  switch (text.trim()) {
    case '1': return 'normal';
    case '2': return 'warn';
    case '4': return 'critical';
    default: return null;
  }
}

// "0.52 0.58 0.59 1/1234 5678", as /proc/loadavg holds it: the one-minute average first.
export function parseLoadavg(text: string): number | null {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s/.exec(text);
  return match ? Number(match[1]) : null;
}

// One file of a /proc tree, or null when this machine doesn't have it. `proc` is the tree's root,
// a parameter so a test can read a captured one.
function procFile(proc: string, name: string): string | null {
  try {
    return readFileSync(`${proc}/${name}`, 'utf8');
  } catch {
    return null;
  }
}

export function parseMeminfo(text: string): { memoryFree: number | null; swapTotal: number | null; swapFree: number | null; swapUsed: number | null } {
  const kb = (name: string) => {
    const match = new RegExp(`^${name}:\\s+([0-9]+) kB`, 'm').exec(text);
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = kb('MemTotal');
  const available = kb('MemAvailable');
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  return {
    memoryFree: total && available !== null ? (available / total) * 100 : null,
    swapTotal: swapTotal ? swapTotal : null,
    swapFree: swapTotal ? swapFree : null,
    swapUsed: swapTotal && swapFree !== null ? swapTotal - swapFree : null,
  };
}

// The share of the last ten seconds in which at least one task stalled on memory, from the `some`
// line of Linux's /proc/pressure/memory. PSI gives stalls, not a level, so these two thresholds
// are this tool's mapping to the same names macOS gives: a tenth of the time stalled is a
// warning, half the time is critical. A file without a readable `some avg10` is unread, never
// normal.
const PSI_WARN_AVG10 = 10;
const PSI_CRITICAL_AVG10 = 50;

export function parsePsiMemory(text: string): MemoryPressure | null {
  const match = /^some\s+avg10=([0-9.]+)/m.exec(text);
  if (!match) return null;
  const stalled = Number(match[1]);
  if (!Number.isFinite(stalled)) return null;
  if (stalled >= PSI_CRITICAL_AVG10) return 'critical';
  if (stalled >= PSI_WARN_AVG10) return 'warn';
  return 'normal';
}

/** One summed sample of the processors' time counters, as `os.cpus()` reports them. */
export type CpuTimesSample = { idle: number; total: number };

function sampleCpuTimes(): CpuTimesSample {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

/** The percent of the window between two samples the processors spent idle; null when the
 *  total counter did not advance (an unread figure, never a zero). */
export function cpuIdlePercent(before: CpuTimesSample, after: CpuTimesSample): number | null {
  const total = after.total - before.total;
  if (total <= 0) return null;
  return Math.max(0, Math.min(100, ((after.idle - before.idle) / total) * 100));
}

/** The window the gate's CPU-idle sample covers: long enough to see a busy CPU, short enough
 *  that a user-facing command does not feel it. */
export const CPU_SAMPLE_WINDOW_MS = 250;

/** The synchronous read's idle sample: two counter reads a short blocking wait apart.
 *  `Atomics.wait` on a fresh buffer is the wait (verified in this runtime 2026-12-13: it blocks
 *  the thread and times out after the asked milliseconds); a platform without it leaves the
 *  figure unread, never guessed. */
export function sampleCpuIdleSync(windowMs: number = CPU_SAMPLE_WINDOW_MS): number | null {
  try {
    const before = sampleCpuTimes();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, windowMs);
    return cpuIdlePercent(before, sampleCpuTimes());
  } catch {
    return null;
  }
}

/** The awaited read's idle sample: the same two reads around a timer, so the event loop is
 *  never held. */
export async function sampleCpuIdleAsync(windowMs: number = CPU_SAMPLE_WINDOW_MS): Promise<number | null> {
  try {
    const before = sampleCpuTimes();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, windowMs));
    return cpuIdlePercent(before, sampleCpuTimes());
  } catch {
    return null;
  }
}

// This platform's figures: macOS's commands on darwin, Linux's /proc everywhere Linux runs.
// `platform` and `proc` are parameters for the tests; the command passes neither.
/** The load component of the existing launch reader, shared with hosted pass pacing. It opens
 *  no child: a spent pane-read budget must not hide that the machine is overloaded. */
export function readLoadPerCore(platform: string = process.platform, proc = '/proc'): number | null {
  const cores = cpus().length;
  if (!cores) return null;
  const one = platform === 'linux' ? parseLoadavg(procFile(proc, 'loadavg') ?? '') : loadavg()[0];
  return one === null || one === undefined ? null : one / cores;
}

export function readMachine(root: string, platform: string = process.platform, proc = '/proc'): Machine {
  const machine: Machine = unreadMachine();
  machine.cpuIdle = sampleCpuIdleSync();
  try {
    const volume = statfsSync(root);
    machine.diskFree = volume.bavail * volume.bsize;
  } catch {}
  if (platform === 'darwin') {
    machine.loadPerCore = readLoadPerCore(platform, proc);
    const pressure = command('memory_pressure', []);
    if (pressure) machine.memoryFree = parseMemoryPressure(pressure);
    machine.pressure = parseVmPressureLevel(command('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']) ?? '');
    const swap = parseSwapUsage(command('sysctl', ['-n', 'vm.swapusage']) ?? '');
    if (swap && swap.total > 0) {
      machine.swapTotal = swap.total;
      machine.swapFree = swap.free;
      machine.swapUsed = swap.used;
    }
  } else if (platform === 'linux') {
    // /proc is always there, and reading it is what the platform's own tools do.
    machine.loadPerCore = readLoadPerCore(platform, proc);
    const info = procFile(proc, 'meminfo');
    if (info !== null) Object.assign(machine, parseMeminfo(info));
    // PSI is a kernel option: a kernel built or booted without it has no file, and the level is
    // unread rather than normal.
    const psi = procFile(proc, 'pressure/memory');
    if (psi !== null) machine.pressure = parsePsiMemory(psi);
  } else {
    machine.loadPerCore = readLoadPerCore(platform, proc);
  }
  return machine;
}

/**
 * The same figures, awaited: the platform's commands are children that can be killed at the
 * pass's deadline or at the loop's stop, so a machine read never holds the event loop. The
 * cheap local reads (load, disk, `/proc`) are taken as the synchronous read takes them, and a
 * command that was killed or aborted leaves its figure unread — null, never a zero and never
 * "fine". The shape with every figure null is the pass's unread machine.
 */
export async function readMachineAsync(root: string, options: ChildOptions = {}, platform: string = process.platform, proc = '/proc'): Promise<Machine> {
  const machine: Machine = unreadMachine();
  machine.cpuIdle = await sampleCpuIdleAsync();
  try {
    const volume = statfsSync(root);
    machine.diskFree = volume.bavail * volume.bsize;
  } catch {}
  if (platform === 'darwin') {
    machine.loadPerCore = readLoadPerCore(platform, proc);
    const pressure = await commandAsync('memory_pressure', [], options);
    if (pressure) machine.memoryFree = parseMemoryPressure(pressure);
    machine.pressure = parseVmPressureLevel(await commandAsync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], options) ?? '');
    const swap = parseSwapUsage(await commandAsync('sysctl', ['-n', 'vm.swapusage'], options) ?? '');
    if (swap && swap.total > 0) {
      machine.swapTotal = swap.total;
      machine.swapFree = swap.free;
      machine.swapUsed = swap.used;
    }
  } else {
    return readMachine(root, platform, proc);
  }
  return machine;
}

/** A size as the file writes it: 1 GB is 1e9 bytes, the same spelling the watch uses. */
export function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/**
 * The gate's readings as one sentence, for the log: the same figures and level the gate
 * compares, in a fixed order, `unread` where one wasn't taken — a line in the log never guesses
 * a reading. Disk and swap print the bytes the gate compared, never a rounded-GB spelling of
 * them: a later launch seeds its growth samples from the newest line's swap figures and must
 * read the figure that was compared, not prose about it (the rounded sentence is for people;
 * the log is also read by the tool). Any of the three swap figures missing makes the whole swap
 * reading unread: a used figure without the total it was taken with is not a reading that was
 * taken.
 */
export function readingsText(machine: Machine): string {
  const load = machine.loadPerCore === null ? 'unread' : `${machine.loadPerCore.toFixed(1)}/core`;
  const memory = machine.memoryFree === null ? 'unread' : `${Math.round(machine.memoryFree)}%`;
  const disk = machine.diskFree === null ? 'unread' : `${machine.diskFree} B free`;
  // An omitted level (an older reading object) is unread like an unreadable one: a missing
  // signal is never printed as `normal`.
  const pressure = machine.pressure ?? 'unread';
  const swap = machine.swapTotal === null || machine.swapUsed === null || machine.swapFree === null
    ? 'unread'
    : `used ${machine.swapUsed} B of ${machine.swapTotal} B (free ${machine.swapFree} B)`;
  // The CPU-idle sample the load clause is decided with, appended last so the line's existing
  // order and prefix are undisturbed.
  const cpu = machine.cpuIdle === null || machine.cpuIdle === undefined ? 'unread' : `${Math.round(machine.cpuIdle)}% idle`;
  return `load ${load}, memory ${memory}, disk ${disk}, pressure ${pressure}, swap ${swap}, cpu ${cpu}`;
}

export type SwapSample = { at: number; used: number };

/**
 * Records `used` and returns how far it sits above the smallest sample still inside the window.
 * The watch and a launch share this, so a figure means the same thing in both places.
 */
export function recordSwap(samples: SwapSample[], used: number, now: number, windowSeconds: number): number {
  samples.push({ at: now, used });
  const kept = samples.filter((sample) => now - sample.at <= windowSeconds * 1000);
  samples.splice(0, samples.length, ...kept);
  return used - Math.min(...kept.map((sample) => sample.used));
}

/**
 * The first `machine:` start limit this reading crosses, or null. A figure that was not read
 * (null) is neither fine nor a refusal, and neither is a pressure level that wasn't read. The
 * load clause is the one exception to a bare figure deciding: the load average counts processes
 * that wait on no CPU, so over `load_start` it refuses only when the sampled CPU idle is below
 * LOAD_REFUSAL_CPU_IDLE_FLOOR, or when that sample wasn't read. Free
 * swap is not a launch limit and is not reported either: the OS keeps swap nearly full while
 * physical memory is free, so the free figure decides nothing; the OS's pressure level refuses
 * at `critical`, and swap growth — the movement, not the level — refuses over its window. Swap
 * growth uses the samples this command has already taken; one reading on its own never crosses it.
 */
/** The CPU-idle floor under which a load over `load_start` still refuses a launch: below it the
 *  CPU is genuinely busy and the load is real work; at or above it the load is processes waiting
 *  on no CPU and is advisory (the reading still logs through readingsText). Decision, teamcli
 *  lead, 2026-12-13, from the 52% idle measured at load 5.2/core. */
export const LOAD_REFUSAL_CPU_IDLE_FLOOR = 25;

export function launchLimit(
  machine: Machine,
  limits: TeamFile['machine'],
  samples: SwapSample[],
  now: number,
): string | null {
  if (
    machine.loadPerCore !== null && machine.loadPerCore > limits.loadStart
    && (machine.cpuIdle === null || machine.cpuIdle === undefined || machine.cpuIdle < LOAD_REFUSAL_CPU_IDLE_FLOOR)
  ) {
    return `the load is ${machine.loadPerCore.toFixed(1)} per core, above ${limits.loadStart}`;
  }
  if (machine.memoryFree !== null && machine.memoryFree < limits.memoryStart) {
    return `free memory is ${Math.round(machine.memoryFree)}%, below ${limits.memoryStart}%`;
  }
  if (machine.diskFree !== null && machine.diskFree < limits.diskMin) {
    return `free disk is ${gb(machine.diskFree)}, below ${gb(limits.diskMin)}`;
  }
  if (machine.pressure === 'critical') {
    return 'memory pressure is critical';
  }
  if (machine.swapUsed !== null) {
    const growth = recordSwap(samples, machine.swapUsed, now, limits.swapGrowthWindow);
    const minutes = Math.floor((limits.swapGrowthWindow * 1000) / 60_000);
    if (growth > limits.swapGrowthMax) {
      return `swap grew by ${gb(growth)} in ${minutes} minutes, above ${gb(limits.swapGrowthMax)}`;
    }
  }
  return null;
}

/**
 * How many seats `team up` may launch and wait on concurrently.
 *
 * `--serial` (or an unreadable load or memory figure, which never counts as fine) runs one seat
 * at a time (`1`). When `launchLimit` passes but the machine is already under load — load per
 * core above 70% of `load_start`, free memory within 10 percentage points of `memory_start`, or
 * the OS's pressure level at `warn` — it falls back to `1` so `allow` re-reads after each seat
 * settles. Free swap never decides: the OS keeps swap nearly full while memory is free. When
 * headroom is present, concurrency scales between `2` and `8` from both remaining load and
 * remaining free memory.
 */
export function launchConcurrency(
  machine: Machine | undefined,
  limits: TeamFile['machine'],
  serial = false,
): number {
  if (serial || !machine) return 1;
  if (machine.loadPerCore === null || machine.memoryFree === null) return 1;
  if (machine.loadPerCore > limits.loadStart * 0.7) return 1;
  if (machine.memoryFree < limits.memoryStart + 10) return 1;
  // A warning level does not refuse a launch, but it is no weather for several at once.
  if (machine.pressure === 'warn' || machine.pressure === 'critical') return 1;
  const loadSlots = Math.floor((limits.loadStart - machine.loadPerCore) * 4);
  const memorySlots = Math.floor((machine.memoryFree - limits.memoryStart) / 3);
  return Math.max(2, Math.min(8, loadSlots, memorySlots));
}

