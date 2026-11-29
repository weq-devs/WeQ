export const TOOL_WINDOW_CLOSE_REQUEST = 'weq:tool-window-close-request';
export const TOOL_WINDOW_DISPOSE = 'weq:tool-window-dispose';

export interface ToolWindowCloseRequest {
  decision?: Promise<boolean>;
}
