import { describe, expect, it } from 'vitest';
import { CONTACT_CARD_FIELDS } from '@weq/service/contact-card';
import {
  CONTACT_CARD_SECTIONS,
  contactCardFieldGroup,
  moveContactCardSectionField,
} from '../src/renderer/src/lib/contactCardSections';

describe('名片设置分区', () => {
  it('每个可配置字段恰好归入一个可见分区', () => {
    const groups = new Set<string>(CONTACT_CARD_SECTIONS.map(({ key }) => key));
    for (const [field] of CONTACT_CARD_FIELDS)
      expect(groups.has(contactCardFieldGroup(field))).toBe(true);
  });

  it('按名片实际位置归类身份、展示及账号资料', () => {
    expect(contactCardFieldGroup('category')).toBe('identity');
    expect(contactCardFieldGroup('signatureUpdated')).toBe('identity');
    expect(contactCardFieldGroup('uid')).toBe('identity');
    expect(contactCardFieldGroup('company')).toBe('basic');
    expect(contactCardFieldGroup('common')).toBe('social');
    expect(contactCardFieldGroup('photos')).toBe('display');
    expect(contactCardFieldGroup('likes')).toBe('account');
    expect(contactCardFieldGroup('sports')).toBe('account');
    expect(contactCardFieldGroup('botFeatures')).toBe('bot');
  });

  it('同分区跨过交错字段排序，不移动其他分区的槽位', () => {
    const order = ['gender', 'qid', 'age', 'level', 'birthday'] as const;
    expect(moveContactCardSectionField([...order], 'birthday', -2)).toEqual([
      'birthday',
      'qid',
      'gender',
      'level',
      'age',
    ]);
    expect(moveContactCardSectionField([...order], 'gender', 1)).toEqual([
      'age',
      'qid',
      'gender',
      'level',
      'birthday',
    ]);
  });

  it('首尾移动不越过分区，未保存的字段不改变配置', () => {
    const order = ['gender', 'qid', 'age', 'email', 'qqShow'] as const;
    const saved = [...order];
    expect(moveContactCardSectionField(saved, 'gender', -1)).toBe(saved);
    expect(moveContactCardSectionField(saved, 'email', 1)).toBe(saved);
    expect(moveContactCardSectionField(['age'], 'birthday', 1)).toEqual(['age']);
  });

  it('身份正文可以跨过固定字段排序，固定字段不会参与移动', () => {
    const saved = ['avatar', 'remark', 'status', 'qqNumber', 'qid'] as const;
    const order = [...saved];
    expect(moveContactCardSectionField(order, 'qqNumber', -1)).toEqual([
      'avatar',
      'qqNumber',
      'status',
      'remark',
      'qid',
    ]);
    expect(moveContactCardSectionField(order, 'status', 1)).toBe(order);
    expect(moveContactCardSectionField(order, 'remark', -1)).toBe(order);
  });
});
