// The `alarm-sources` policy's vocabulary: the machines whose alarm outbox this machine pulls for
// the entity's orchestrator (FLO-1529). One or more `name=target` pairs, comma separated: the
// name is how the machine is called here, the target is the ssh destination this user already
// reaches it by (`user@host` or a host alias). The empty default names no machine, and nothing
// is pulled.

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;

export type AlarmSource = { node: string; target: string };

/** Parses an `alarm-sources` value, or null when it is not one. The empty value is no machine. */
export function parseAlarmSourcesValue(raw: unknown): AlarmSource[] | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '') return [];
  const out: AlarmSource[] = [];
  for (const part of text.split(',')) {
    const [node, target, extra] = part.trim().split('=').map((one) => one.trim());
    if (extra !== undefined || node === undefined || target === undefined || !NAME.test(node) || !TARGET.test(target)) return null;
    if (out.some((one) => one.node === node)) return null;
    out.push({ node, target });
  }
  return out;
}

/** Why a raw value is not an `alarm-sources` value, in the words `team policy set` refuses it with. */
export function alarmSourcesValueProblem(raw: unknown): string | null {
  if (parseAlarmSourcesValue(raw) !== null) return null;
  return 'alarm-sources is one or more name=ssh-target pairs, comma separated: a name of lowercase letters, digits and hyphens, and a user@host or host alias, each name once';
}
