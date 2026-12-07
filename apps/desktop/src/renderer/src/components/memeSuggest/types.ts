/** 输入联想梗图条与宿主之间的共享类型（渲染层内部）。 */
export interface MemeSendItem {
  /** 资源 id（32 位 hex）。 */
  id: string;
  /** 原图宽高（发送与乐观气泡用）。 */
  width: number;
  height: number;
  /** 原图 CDN 直链（带服务端签名，发送用）。 */
  url: string;
  /** 缩略图直链（带签名，仅展示用）。 */
  thumbUrl: string;
}
