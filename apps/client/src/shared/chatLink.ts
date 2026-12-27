/** Public opaque identifiers only. Keys, paths, prompts and commands don't belong in URLs. */
export interface ChatLink {
  keyId: string;
  projectId: string;
  sessionId: string;
}
const exactLink = /^smartrouter:\/\/chat\/([a-f0-9]{16})\/([\w-]{1,512})\/([\w-]{1,512})$/;
export function readChatLink(input: unknown): ChatLink | undefined {
  if (typeof input !== 'string' || input.length > 1100 || /[\r\n]/.test(input)) return;
  const match = exactLink.exec(input);
  if (match) return { keyId: match[1]!, projectId: match[2]!, sessionId: match[3]! };
}
export function makeChatLink(link: ChatLink) {
  const uri = ['smartrouter://chat', link.keyId, link.projectId, link.sessionId].join('/');
  if (!readChatLink(uri)) throw new Error('无法为此对话生成链接。');
  return uri;
}
