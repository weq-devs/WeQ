import { useState } from 'react';
import { FileDown } from 'lucide-react';
import { accountGatewayPath } from '../../lib/accountGateway';
import { trpc } from '../../trpc/client';
import { Card, Row } from './controls';

export function AccountEnvExport({ disabled }: { disabled: boolean }) {
  const [message, setMessage] = useState('');
  const exportEnv = trpc.wonderfulTools.exportAccountEnv.useMutation();

  async function save() {
    setMessage('');
    try {
      const result = await exportEnv.mutateAsync();
      if (!result.saved) return;
      if (result.downloadId) {
        const link = document.createElement('a');
        link.href = accountGatewayPath(`/_download/${encodeURIComponent(result.downloadId)}`);
        link.download = '.env';
        link.click();
        setMessage('已开始下载');
      } else {
        setMessage(`已保存至 ${result.path}`);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <Card title="账号测试配置" icon={<FileDown size={15} />} settingId="account-env-export">
      <Row
        label="导出 .env"
        desc="导出当前账号的测试脚本配置，文件包含数据库密钥，请妥善保管。"
        control={
          <button
            type="button"
            className="weq-set-btn"
            disabled={disabled || exportEnv.isLoading}
            onClick={save}
          >
            {exportEnv.isLoading ? '导出中…' : '导出'}
          </button>
        }
      />
      {message && <p role="status">{message}</p>}
    </Card>
  );
}
