export function parseProxyLogMetadata(rawMessage) {
  const dispatch = rawMessage.match(/^\[protocol:([a-z]+)\]\[sends:(\d+)\](?:\[retry-reason:([a-z]+\/(?:\d{3}|network))\])?/);
  if (dispatch) rawMessage = rawMessage.slice(dispatch[0].length).trimStart();
  const clientMatch = rawMessage.match(/\[client:([^\]]+)\]/i);
  const sessionMatch = rawMessage.match(/\[session:([^\]]+)\]/i);
  const downstreamMatch = rawMessage.match(/\[downstream:([^\]]+)\]/i);
  const upstreamMatch = rawMessage.match(/\[upstream:([^\]]+)\]/i);
  const usageMatch = rawMessage.match(/\[usage:([^\]]+)\]/i);
  const messageText = rawMessage.replace(
    /^\s*(?:\[(?:client|session|downstream|upstream|usage):[^\]]+\]\s*)+/i,
    '',
  ).trim();

  return {
    upstreamProtocol: dispatch?.[1] ?? null,
    upstreamSends: dispatch ? Number(dispatch[2]) : null,
    retryReason: dispatch?.[3] ?? null,
    clientKind: clientMatch?.[1]?.trim() || null,
    sessionId: sessionMatch?.[1]?.trim() || null,
    downstreamPath: downstreamMatch?.[1]?.trim() || null,
    upstreamPath: upstreamMatch?.[1]?.trim() || null,
    usageSource: usageMatch?.[1]?.trim() || null,
    messageText,
  };
}
