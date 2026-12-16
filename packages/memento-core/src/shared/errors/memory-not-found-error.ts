/** 기억이 없거나 호출자 범위 밖이다. 두 경우의 문구는 같아야 한다 */
export class MemoryNotFoundError extends Error {
  constructor(memoryId: string, message = `Memory with ID '${memoryId}' not found`) {
    super(message);
    this.name = 'MemoryNotFoundError';
  }
}
