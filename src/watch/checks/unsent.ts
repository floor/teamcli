import { reported, type SeatCheck } from '../check.ts';

// Text read as held in the composer: a seat herdr calls idle whose own screen reads as holding
// text in its input box. The reading is the screen's, not proof of who put the text there — a
// rotating hint drawn in an undeclared colour reads the same way — so the check says only what
// the screen shows and never tells anyone to clear the box. It is reported once the same readable draft has
// stood for `unsent_after`, and its clock clears the moment the seat is anything else —
// running, at a prompt, or holding nothing.
export const unsent: SeatCheck = {
  name: 'unsent',
  run(seat, ctx) {
    if (seat.draftSince === undefined || seat.ownBox !== undefined) return [];
    if (ctx.now - seat.draftSince < ctx.watch.unsentAfter * 1000) return [];
    if (seat.queued) {
      return reported(ctx.once(`unsent:${seat.name}`, `${seat.name}: blocked: unsent input`));
    }
    return reported(ctx.once(`unsent:${seat.name}`, `${seat.name}: its input box reads as holding text; nothing is typed there`));
  },
};
