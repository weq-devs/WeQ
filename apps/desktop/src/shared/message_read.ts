export interface MessageReadWindow {
  owner: string;
  generation: number;
}

export interface MessageDbTarget {
  kind: 'c2c' | 'group';
  conv: string;
}

export interface MessageDbNotice {
  at: number;
  /** 已确认有新消息的会话。文件变更缺少目标时省略。 */
  targets?: MessageDbTarget[];
  /** 同次文件变化已发过定向通知的会话，可延后校准同序号替换。 */
  notifiedTargets?: MessageDbTarget[];
  /** WeQ 已写入草稿。只刷新草稿读取。 */
  draftChanged?: true;
}

export interface MessagePageStage<T> {
  rows: T[];
  complete: boolean;
  reuseLocal?: boolean;
}
