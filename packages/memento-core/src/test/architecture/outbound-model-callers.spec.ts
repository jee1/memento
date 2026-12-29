import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 밖의 모델을 부르는 자리의 목록 (#1937). `OutboundText` 타입은 판정기의 입구만 지킨다. 전송 층(ChatLlmPort, SystemOneClient, SDK, fetch)은
 * 아무 글이나 받으므로, 새 호출처가 생기면 이 시험이 실패한다. 기억 본문이 실리면 `shared/utils/attachment-egress.ts` 의 관문을 거친 뒤 여기에 적는다.
 */
const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CALL = /\.(?:complete|ask|messages\.create|completions\.create|generateContent|embedContent|embeddings\.create)\(|\bfetch\(|\boutboundTextFrom\(/;

const CALLERS: Readonly<Record<string, string>> = {
  // 받은 글을 그대로 보내는 전송 층. 무엇을 보낼지는 아래 호출처가 정한다
  'shared/services/chat-llm/anthropic-chat-llm.ts': '전송',
  'shared/services/chat-llm/gemini-chat-llm.ts': '전송',
  'shared/services/chat-llm/ollama-chat-llm.ts': '전송',
  'shared/services/chat-llm/openai-chat-llm.ts': '전송',
  'shared/services/typesafe/system-one-client.ts': '전송',
  'domains/personal-agent/adapters/gemini-chat-llm-adapter.ts': '전송',
  'domains/personal-agent/adapters/ollama-chat-llm-adapter.ts': '전송',
  'domains/personal-agent/adapters/openai-chat-llm-adapter.ts': '전송',
  // 관문을 거친 글만 받는 판정기
  'domains/consolidation/services/cluster-judge.ts': 'OutboundText 를 받는다',
  'domains/consolidation/services/summarization-service.ts': 'Outbound 를 받는다',
  'domains/consolidation/services/sleep-consolidation-service.ts': 'Outbound 군집에서 나온 요약만 다시 보낸다',
  'domains/memory/procedural/procedural-llm-extractor.ts': '실패 기록에 첨부 글이 있으면 모델을 부르지 않는다',
  'domains/memory/supersede/supersede-judge.ts': 'Outbound 를 받는다',
  'domains/personal-agent/services/personal-knowledge-agent-service.ts': '묶음은 ToolContextKnowledgeContextAdapter 가 outboundFilter 로 거른다',
  'domains/relation/services/jev-relation-judge.ts': 'Outbound 를 받는다',
  'domains/relation/services/llm-based-relation-extractor.ts': 'Outbound 를 받는다',
  'domains/search/services/relevance-gate/jev-relevance-gate.ts': 'OutboundText 를 받는다',
  // 아직 첨부 글이 가는 길 (spec 8 표)
  'domains/embedding/services/gemini-embedding-service.ts': '원격 임베딩을 고른 설치',
  'domains/embedding/services/openai-embedding-service.ts': '원격 임베딩을 고른 설치',
  // 모델에 글을 보내지 않는다
  'domains/memory/attachment/attachment-job-worker.ts': '작업 끝내기',
  'shared/services/chat-llm/ollama-chat-llm-support.ts': '모델 목록 확인',
  'shared/services/llm-client-initializer/ollama.ts': '모델 목록 확인',
  'shared/utils/attachment-egress.ts': 'outboundTextFrom 정의',
  'shared/utils/retry-manager.ts': '주석의 예',
};

/** 기억 본문이나 질의를 판정기에 보내기 직전에 글 정리 규칙을 부르는 자리. 가린 뒤에 자르므로 자르는 파일에서 부른다 */
const REDACTS_BEFORE_SENDING = [
  'domains/consolidation/services/cluster-judge.ts',
  'domains/memory/procedural/procedural-llm-extractor.ts',
  'domains/memory/supersede/supersede-judge.ts',
  'domains/relation/services/jev-relation-judge.ts',
  'domains/relation/services/llm-based-relation-extractor.ts',
  'domains/relation/services/relation-candidate-pool.ts',
  'domains/search/services/relevance-gate/jev-relevance-gate.ts',
];

async function productionFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => {
    if (entry.name === 'test' || entry.name === '__tests__') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  }))).flat();
}

describe('밖의 모델을 부르는 자리', () => {
  it('목록에 적힌 파일뿐이다', async () => {
    const found: string[] = [];
    for (const file of await productionFiles(srcRoot)) {
      if (CALL.test(await readFile(file, 'utf8'))) found.push(path.relative(srcRoot, file).split(path.sep).join('/'));
    }
    expect(found.sort()).toEqual(Object.keys(CALLERS).sort());
  });

  it.each(REDACTS_BEFORE_SENDING)('%s 는 보내기 전에 글 정리 규칙을 부른다', async (file) => {
    expect(await readFile(path.join(srcRoot, file), 'utf8')).toMatch(/\bredactText\(|\.map\(redactText\)|\bredactStructured\(|\brelationTextToSend\(/);
  });
});
