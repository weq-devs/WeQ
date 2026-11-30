export function isCommonRelationshipMetric(metric: string) {
  return metric === 'commonFriends' || metric === 'commonGroups';
}

export function isNonPersonalContact(contact?: {
  kind?: string;
  isBot?: boolean;
  extInfo?: { isEnterprise?: boolean } | null;
}) {
  return Boolean(contact?.isBot || contact?.kind === 'bot' || contact?.extInfo?.isEnterprise);
}
