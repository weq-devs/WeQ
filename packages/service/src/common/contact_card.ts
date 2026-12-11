export const CONTACT_CARD_FIELDS = [
  ['avatar', '头像', true],
  ['pendant', '头像挂件', false],
  ['nickname', '昵称', true],
  ['status', '在线状态', true],
  ['friendRelationship', '好友关系', false],
  ['category', '好友分组', false],
  ['accountIdentity', '账号身份（机器人、企业用户）', true],
  ['signatureUpdated', '签名更新时间', false],
  ['remark', '备注', true],
  ['qqNumber', 'QQ 号', true],
  ['qid', 'QID', false],
  ['uid', 'UID', false],
  ['signature', '当前签名', true],
  ['qqShow', '当前 QQ 秀', false],
  ['gender', '性别', true],
  ['age', '年龄', true],
  ['birthday', '生日', true],
  ['constellation', '星座', true],
  ['region', '所在地', true],
  ['zodiac', '生肖', false],
  ['bloodType', '血型', false],
  ['school', '学校', false],
  ['occupation', '职业', false],
  ['labels', '标签', false],
  ['photos', '精选图片', false],
  ['sports', '今日运动步数', true],
  ['common', '共同关系', false],
  ['intimacy', 'QQ 亲密度', false],
  ['relations', '关系标签', false],
  ['marks', '互动标识摘要', false],
  ['privileges', '已开通特权', true],
  ['level', 'QQ 等级', true],
  ['energy', 'QQ 能量值', false],
  ['likes', '累计获赞', false],
  ['company', '公司', false],
  ['email', '邮箱', false],
  ['description', '个人说明', false],
  ['friendClue', '好友添加信息', false],
  ['botDescription', '机器人简介', true],
  ['botFeatures', '机器人功能', true],
] as const;
export const CONTACT_GROUP_FIELDS = [
  ['groupNickname', '群昵称', true],
  ['groupTitle', '专属头衔', false],
  ['groupRole', '群角色', false],
  ['leftGroup', '退群状态', false],
  ['groupLevel', '群等级', false],
  ['joinedAt', '入群时间', false],
  ['lastSpeakAt', '最后群发言时间', false],
  ['muteUntil', '禁言截止', false],
  ['senderNameHistory', '历史称呼', false],
] as const;
export type ContactCardField = (typeof CONTACT_CARD_FIELDS)[number][0];
export const CONTACT_IDENTITY_BODY_FIELDS = [
  'remark',
  'qqNumber',
  'qid',
  'uid',
  'signature',
] as const;
export function isContactIdentityBodyField(
  key: ContactCardField,
): key is (typeof CONTACT_IDENTITY_BODY_FIELDS)[number] {
  return CONTACT_IDENTITY_BODY_FIELDS.some((field) => field === key);
}
export type ContactGroupField = (typeof CONTACT_GROUP_FIELDS)[number][0];
export type ContactCardContent = ContactCardField | ContactGroupField;
export interface ContactCardSettings {
  visible: Record<ContactCardContent, boolean>;
  order: ContactCardField[];
  groupOrder: ContactGroupField[];
}
const fields = [...CONTACT_CARD_FIELDS, ...CONTACT_GROUP_FIELDS];
export const DEFAULT_CONTACT_CARD: ContactCardSettings = {
  visible: Object.fromEntries(fields.map(([key, , enabled]) => [key, enabled])) as Record<
    ContactCardContent,
    boolean
  >,
  order: order(
    [
      'qqShow',
      'pendant',
      'qqNumber',
      'signatureUpdated',
      'gender',
      'age',
      'birthday',
      'constellation',
      'region',
      'zodiac',
      'bloodType',
      'school',
      'occupation',
      'labels',
      'photos',
      'sports',
      'status',
      'common',
      'category',
      'intimacy',
      'relations',
      'marks',
      'privileges',
      'level',
      'energy',
      'likes',
      'qid',
      'uid',
      'company',
      'email',
      'description',
      'friendClue',
      'botDescription',
      'botFeatures',
      'avatar',
      'nickname',
      'friendRelationship',
      'accountIdentity',
      'remark',
      'signature',
    ] satisfies ContactCardField[],
    CONTACT_CARD_FIELDS.map(([key]) => key),
  ),
  groupOrder: order(
    ['leftGroup', 'groupNickname', 'groupRole', 'groupTitle'] satisfies ContactGroupField[],
    CONTACT_GROUP_FIELDS.map(([key]) => key),
  ),
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function order<T extends string>(value: unknown, defaults: readonly T[]): T[] {
  const known = new Set<string>(defaults);
  const selected = Array.isArray(value)
    ? value.filter((key): key is T => typeof key === 'string' && known.has(key))
    : [];
  return [...new Set([...selected, ...defaults])];
}
function groupOrder(value: unknown): ContactGroupField[] {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_CONTACT_CARD.groupOrder];
  // 旧版只能为等级和时间排序，新开关沿用这些字段前后的原有位置。
  const leading = (['groupNickname', 'groupTitle', 'groupRole', 'leftGroup'] as const).filter(
    (key) => !value.includes(key),
  );
  return order([...leading, ...value], DEFAULT_CONTACT_CARD.groupOrder);
}
function cardOrder(value: unknown): ContactCardField[] {
  const normalized = order(value, DEFAULT_CONTACT_CARD.order);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    (value.includes('remark') && value.includes('qqNumber'))
  )
    return normalized;
  // 旧版身份正文使用固定顺序，保留其渲染顺序和其他分区已保存的排序。
  let index = 0;
  return normalized.map((key) =>
    isContactIdentityBodyField(key) ? CONTACT_IDENTITY_BODY_FIELDS[index++]! : key,
  );
}
/** 旧配置缺项补默认，未知及已移除字段不重新进入设置。 */
export function normalizeContactCard(value: unknown): ContactCardSettings {
  const source = record(value) ? value : {};
  const visible = record(source.visible) ? source.visible : {};
  return {
    visible: Object.fromEntries(
      fields.map(([key, , fallback]) => [
        key,
        typeof visible[key] === 'boolean' ? visible[key] : fallback,
      ]),
    ) as Record<ContactCardContent, boolean>,
    order: cardOrder(source.order),
    groupOrder: groupOrder(source.groupOrder),
  };
}
export function moveContactCardField<T extends string>(keys: T[], key: T, offset: number): T[] {
  const index = keys.indexOf(key);
  const next = index + offset;
  if (index < 0 || next < 0 || next >= keys.length) return keys;
  const result = [...keys];
  result.splice(index, 1);
  result.splice(next, 0, key);
  return result;
}
