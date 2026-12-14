import { logger } from '@memento/core';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleDetached } from './settle-detached.js';

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('settleDetached', () => {
  afterEach(() => vi.restoreAllMocks());

  it('answers 500 and throws nothing when the failure cannot be logged', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => {
      throw new Error('log sink down');
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const res = { headersSent: false, status: vi.fn().mockReturnThis(), end: vi.fn() };
    try {
      settleDetached(() => Promise.reject(new Error('work failed')), 'detached work failed', res as unknown as Response);
      await settled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.end).toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });
});
