export function isRetryableEmbeddingError(error: Error): boolean {
  // 네트워크 에러나 일시적 오류만 재시도
  const message = error.message.toLowerCase();
  return message.includes('network') || 
         message.includes('timeout') || 
         message.includes('rate limit') ||
         message.includes('server error') ||
         message.includes('503') ||
         message.includes('502') ||
         message.includes('500');
}
