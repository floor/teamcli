/** Local receiver diagnostics; never part of a signed alarm or message. */
export type AlarmStreamSourceStatus = {
  node: string;
  state: 'connecting' | 'connected' | 'fallback-pull' | 'backoff' | 'refused';
  connectedSince: string | null;
  lastFrameAt: string | null;
  alarmsDelivered: number;
  mainMessagesDelivered: number;
  lastError: string | null;
};
export type AlarmStreamsStatus = { sources: AlarmStreamSourceStatus[]; configurationError: string | null };

/** Ignore an old daemon's absent field, and malformed diagnostic fields. */
export function alarmStreamsStatusOf(raw: unknown): AlarmStreamsStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.sources) || !(value.configurationError === null || typeof value.configurationError === 'string')) return undefined;
  const sources: AlarmStreamSourceStatus[] = [];
  for (const rawSource of value.sources) {
    if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource)) return undefined;
    const source = rawSource as Record<string, unknown>;
    if (typeof source.node !== 'string' || !['connecting', 'connected', 'fallback-pull', 'backoff', 'refused'].includes(String(source.state))
      || ![source.connectedSince, source.lastFrameAt, source.lastError].every(field => field === null || typeof field === 'string')
      || ![source.alarmsDelivered, source.mainMessagesDelivered].every(field => typeof field === 'number' && Number.isSafeInteger(field) && field >= 0)) return undefined;
    sources.push(source as AlarmStreamSourceStatus);
  }
  return { sources, configurationError: value.configurationError as string | null };
}
