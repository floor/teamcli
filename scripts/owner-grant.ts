// Writes the card of an owner grant (src/grants.ts) for 0.5's owner page to show. Nothing is granted
// until the owner signs it there. It goes, with the import script, when the last team has moved.
//
//   bun scripts/owner-grant.ts --entity <entity> --requester <seat@team> --commands doctor,up,send,down
//                              --teams <team,team> --until <ISO time> [--note <why>]
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Config } from '../src/config.ts';
import { newCard, writeCard } from '../src/grants.ts';
import { paths } from '../src/paths.ts';

const { values } = parseArgs({
  options: { entity: { type: 'string' }, requester: { type: 'string' }, commands: { type: 'string' }, teams: { type: 'string' }, until: { type: 'string' }, note: { type: 'string' } },
});
if (!values.entity || !values.requester || !values.commands || !values.teams || !values.until) {
  console.error('usage: bun scripts/owner-grant.ts --entity <entity> --requester <seat@team> --commands <a,b> --teams <a,b> --until <ISO time> [--note <why>]');
  process.exit(2);
}
const config = new Config(paths());
const entity = config.entity(values.entity);
const teams = values.teams.split(',').filter((team) => team !== '');
const unknown = teams.filter((team) => entity.teams[team] === undefined);
if (unknown.length > 0) {
  console.error(`${values.entity} has no team ${unknown.join(', ')}`);
  process.exit(1);
}
try {
  const card = newCard({ entity: entity.name, requester: values.requester, commands: values.commands.split(','), teams, until: values.until, ...(values.note ? { note: values.note } : {}) });
  const file = writeCard(entity.dir, card);
  console.log(`written: ${file}`);
  console.log(`${card.request_id}: ${card.requester} may run ${card.commands.join(', ')} on ${card.teams.join(', ')} until ${card.until}, once the owner signs it by ${card.expires_at}`);
  console.log(`the signed answer will be ${join(entity.dir, 'grants', `${card.request_id}.seat-answer.json`)}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
