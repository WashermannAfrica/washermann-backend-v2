import { OrderDraftsService } from './order-drafts.service';
import { OrderDraft } from '../../database/entities/order-draft.entity';

describe('OrderDraftsService', () => {
  const build = (existing: Partial<OrderDraft> | null) => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(existing),
      create: jest.fn((v) => v),
      save: jest.fn((v) => Promise.resolve(v)),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      find: jest.fn().mockResolvedValue([]),
    };
    const service = new OrderDraftsService(repo as never);
    return { service, repo };
  };

  it('creates a draft when none exists', async () => {
    const { service, repo } = build(null);
    const res = await service.save('user-1', {
      flowKind: 'wash',
      payload: { bagId: 'b1' },
      currentStep: 'items',
      clientUpdatedAt: '2026-12-25T10:00:00.000Z',
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', flowKind: 'wash' }),
    );
    expect(res.payload).toEqual({ bagId: 'b1' });
  });

  it('updates the existing draft with a newer snapshot', async () => {
    const existing: Partial<OrderDraft> = {
      id: 'd1',
      userId: 'user-1',
      flowKind: 'wash',
      payload: { bagId: 'old' },
      clientUpdatedAt: new Date('2026-12-25T10:00:00.000Z'),
    };
    const { service, repo } = build(existing);
    const res = await service.save('user-1', {
      flowKind: 'wash',
      payload: { bagId: 'new' },
      clientUpdatedAt: '2026-12-25T11:00:00.000Z',
    });
    expect(res.payload).toEqual({ bagId: 'new' });
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale snapshot (older than stored)', async () => {
    const existing: Partial<OrderDraft> = {
      id: 'd1',
      userId: 'user-1',
      flowKind: 'wash',
      payload: { bagId: 'newer' },
      clientUpdatedAt: new Date('2026-12-25T12:00:00.000Z'),
    };
    const { service, repo } = build(existing);
    const res = await service.save('user-1', {
      flowKind: 'wash',
      payload: { bagId: 'stale' },
      clientUpdatedAt: '2026-12-25T11:00:00.000Z',
    });
    expect(res.payload).toEqual({ bagId: 'newer' });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('removes a draft for a flow', async () => {
    const { service, repo } = build(null);
    await service.remove('user-1', 'logistics');
    expect(repo.delete).toHaveBeenCalledWith({
      userId: 'user-1',
      flowKind: 'logistics',
    });
  });
});
