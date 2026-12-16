export function createKeptRunsNotice(input: { home: string; now?: () => Date; notify: (notice: {id: string; text: string}) => Promise<boolean> }) {
  return { async pass(_options: { deadline?: number; limit?: number } = {}) { return { visited: 0, pending: false }; }, close() {}, summary() { return 'kept: no end proof; inventory pending'; } };
}
