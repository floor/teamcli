/** A problem the person or the agent can act on. It is printed without a stack, with its hint. */
export class UserError extends Error {
  readonly hint: string | undefined;

  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}
