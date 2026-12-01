import { describe, expect, it } from 'vitest';

import { BillOpenError, deleteEvent } from './mutations';

const client = (error: { code?: string; message: string } | null) =>
  ({ from: () => ({ delete: () => ({ eq: async () => ({ error }) }) }) }) as never;

describe('deleteEvent', () => {
  it('an appointment with a closed bill is a BillOpenError, not a generic failure', async () => {
    await expect(deleteEvent(client({ code: 'AG016', message: 'booking_closing_open_delete' }), 'e1')).rejects.toBeInstanceOf(BillOpenError);
  });

  it('other errors keep the old failure; success resolves', async () => {
    await expect(deleteEvent(client({ code: '42501', message: 'denied' }), 'e1')).rejects.toThrow(/Failed to delete event/);
    await expect(deleteEvent(client(null), 'e1')).resolves.toBeUndefined();
  });
});
