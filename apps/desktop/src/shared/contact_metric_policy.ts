export function isPersonalContactMetric(metric: string) {
  return (
    metric === 'commonFriends' ||
    metric === 'commonGroups' ||
    metric === 'energy' ||
    metric === 'likeCount'
  );
}

export function isNonPersonalContact(contact?: {
  kind?: string;
  isBot?: boolean;
  extInfo?: { isEnterprise?: boolean } | null;
}) {
  return Boolean(contact?.isBot || contact?.kind === 'bot' || contact?.extInfo?.isEnterprise);
}
