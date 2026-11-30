import { expect, it } from 'vitest';
import { groupFriends, sortFriends } from '../src/renderer/src/lib/contactListOrder';
import { friendSortDetail } from '../src/renderer/src/lib/contactDirectoryPresentation';
import { contactCacheFields } from '../src/renderer/src/lib/contactCachePolicy';
import type { Contact } from '../src/renderer/src/im-template/template/types';

const ext = {
  occupation: 13,
  bloodType: 5,
  zodiac: 1,
  interactMarks: [],
  privileges: [],
  interests: [],
  album: [],
};
const contact = (id: string, sigUpdateTime?: number): Contact => ({
  id,
  identityLabel: 'QQ',
  identityValue: '10001',
  username: id,
  displayName: id,
  createdAt: '',
  avatarUrl: null,
  sigUpdateTime,
  extInfo: ext,
});
const seconds = Date.parse('2026-11-10T16:01:02Z') / 1000;

it('签名时间正反序均未知沉底，默认并列稳定，不走在线指标', () => {
  const rows = [
    contact('unknown'),
    contact('b', seconds),
    contact('a', seconds),
    contact('new', seconds + 1),
    contact('invalid', seconds * 1000),
  ];
  expect(sortFriends(rows, 'sigUpdateTime', true, {}).map((row) => row.id)).toEqual([
    'new',
    'a',
    'b',
    'invalid',
    'unknown',
  ]);
  expect(sortFriends(rows, 'sigUpdateTime', false, {}).map((row) => row.id)).toEqual([
    'a',
    'b',
    'new',
    'invalid',
    'unknown',
  ]);
  expect(contactCacheFields('sort', 'sigUpdateTime')).toEqual([]);
  expect(friendSortDetail(rows[1]!, 'sigUpdateTime', {})?.text).toContain('2026-11-11 00:01:02');
  expect(
    groupFriends([contact('a'), { ...contact('b'), extInfo: null }], 'occupation', {}).map(
      (group) => group.name,
    ),
  ).toEqual(['学生', '职业未知']);
});
