/** 라우터가 경로 인자를 푸는 것과 같게 푼다. 깨진 percent 인코딩은 받은 그대로 쓴다. */
export function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
