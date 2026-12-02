import type { Request } from 'express';
import { parseSearchCaller, type SearchCaller } from '@memento/core';

/** #1910: X-Memento-Caller 는 허용 목록(hook, model) 값만 받는다. 그 밖의 값은 없는 것으로 본다. */
export function readCallerHeader(req: Request): SearchCaller | undefined {
  return parseSearchCaller(req.get('x-memento-caller'));
}
