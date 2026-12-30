import { Checkbox, InputNumber, Space, Typography } from 'antd';
import { DEFAULT_ARTIFACT_BYTES, HARD_ARTIFACT_BYTES, PREVIEW_ARTIFACT_BYTES } from '../../../../../../packages/core/src/artifacts';
import type { KeyPolicy } from '@shared/types';

const MiB = 1024 ** 2;

/** 单文件大小和布尔权限分别传递。收回最后一个读取动作时同步清除跨项目许可。 */
export function ArtifactFields({ supported, policy, update }: {
  supported: boolean; policy: KeyPolicy; update(next: KeyPolicy): void;
}) {
  if (!supported) return <Typography.Text type="secondary">文件下载和预览需要网关 0.53.0 或更高版本。</Typography.Text>;
  const enabled = policy.files && (policy.artifactDownload || policy.artifactPreview);
  const grant = (name: 'artifactDownload' | 'artifactPreview', on: boolean) => {
    const next = { ...policy, [name]: on || undefined };
    if (!next.artifactDownload && !next.artifactPreview) next.artifactCrossProject = undefined;
    update(next);
  };
  return <div style={{ borderInlineStart: '3px solid var(--ant-color-border)', paddingInlineStart: 14 }}>
    <Space direction="vertical" size={8}>
      <Typography.Text strong>对话文件成果</Typography.Text>
      <Space wrap>
        <Checkbox disabled={!policy.files} checked={!!policy.artifactDownload}
          onChange={e => grant('artifactDownload', e.target.checked)}>允许下载</Checkbox>
        <Checkbox disabled={!policy.files} checked={!!policy.artifactPreview}
          onChange={e => grant('artifactPreview', e.target.checked)}>允许预览</Checkbox>
      </Space>
      <Checkbox disabled={!enabled || !!policy.restrictReads} checked={!!policy.artifactCrossProject}
        onChange={e => update({ ...policy, artifactCrossProject: e.target.checked || undefined })}>允许同一 Key 跨项目获取（需用户确认）</Checkbox>
      <Space wrap>
        <span>单文件上限</span>
        <InputNumber aria-label="成果单文件上限" min={1} max={HARD_ARTIFACT_BYTES / MiB} precision={0}
          disabled={!enabled} placeholder={String(DEFAULT_ARTIFACT_BYTES / MiB)}
          value={policy.artifactMaxBytes == null ? null : policy.artifactMaxBytes / MiB}
          onChange={n => update({ ...policy, artifactMaxBytes: n === null ? undefined : n * MiB })} />
        <span>MiB</span>
      </Space>
      <Typography.Text type="secondary">
        {!policy.files && '请先启用 VPS 项目文本浏览。'}预览也会传出内容，最多 {PREVIEW_ARTIFACT_BYTES / MiB} MiB。单文件留空默认 {DEFAULT_ARTIFACT_BYTES / MiB} MiB。
        {policy.restrictReads && '限制读取时只允许当前项目。'}
      </Typography.Text>
    </Space>
  </div>;
}
