import { FAILSAFE_SCHEMA, load } from 'js-yaml';

export interface SkillDraft {
  name: string;
  description: string;
  instructions: string;
}

export const skillLimit = 512 * 1024;
export function skillNameValid(value:string) {
  return value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function skillReady(value: SkillDraft) {
  return skillNameValid(value.name) && !!value.description.trim() && value.description.length <= 1024 &&
    !/[\u0000-\u001f]/.test(value.description) && !!value.instructions.trim() &&
    !value.instructions.includes('\0') && value.instructions.length <= 128000;
}

/** Import one document as an editable draft. No script, URL or sibling file is followed. */
export function readSkillDraft(source:string): SkillDraft {
  if (new TextEncoder().encode(source).byteLength > skillLimit || source.includes('\0')) {
    throw new Error('请选择不超过 512 KB 的 UTF-8 文本文件。');
  }
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const head = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!head || !head[1] || head[1].length > 16384) {
    throw new Error('SKILL.md 需要以两行 --- 包围名称和描述。文件头最长 16,384 个字符。');
  }
  let data:unknown;
  try {
    data = load(head[1], { schema:FAILSAFE_SCHEMA });
  } catch {
    throw new Error('无法读取 SKILL.md 文件头，请检查 YAML 格式。');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !Object.hasOwn(data,'name') || !Object.hasOwn(data,'description')) {
    throw new Error('文件头需要包含 name 和 description。');
  }
  const { name, description } = data as Record<string,unknown>;
  if (typeof name !== 'string' || typeof description !== 'string') {
    throw new Error('名称和描述必须是文本。');
  }
  const draft = {
    name:name.trim(),
    description:description.trim().replace(/[\t\n\r ]+/g,' '),
    instructions:text.slice(head[0].length).trim(),
  };
  if (!skillNameValid(draft.name)) throw new Error('技能名称仅支持 1–64 位小写字母、数字和单词间的连字符。');
  if (!skillReady(draft)) throw new Error('请填写完整的描述和正文。描述限 1,024 个字符，正文限 128,000 个字符。');
  return draft;
}
