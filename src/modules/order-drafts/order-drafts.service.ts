import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import {
  OrderDraft,
  OrderDraftFlow,
} from '../../database/entities/order-draft.entity';
import { SaveDraftDto } from './dto/save-draft.dto';

@Injectable()
export class OrderDraftsService {
  constructor(
    @InjectRepository(OrderDraft)
    private readonly repo: Repository<OrderDraft>,
  ) {}

  /**
   * Upsert the user's draft for a flow. Idempotent per (user, flow). A snapshot
   * older than the one already stored (by device clock) is ignored, so a stale
   * device can never overwrite newer progress made elsewhere.
   */
  async save(userId: string, dto: SaveDraftDto): Promise<OrderDraft> {
    const clientUpdatedAt = new Date(dto.clientUpdatedAt);
    const existing = await this.repo.findOne({
      where: { userId, flowKind: dto.flowKind },
    });

    if (existing) {
      if (existing.clientUpdatedAt.getTime() > clientUpdatedAt.getTime()) {
        return existing; // incoming write is stale; keep newer state
      }
      existing.payload = dto.payload;
      existing.currentStep = dto.currentStep ?? null;
      existing.clientUpdatedAt = clientUpdatedAt;
      return this.repo.save(existing);
    }

    return this.repo.save(
      this.repo.create({
        userId,
        flowKind: dto.flowKind,
        payload: dto.payload,
        currentStep: dto.currentStep ?? null,
        clientUpdatedAt,
      }),
    );
  }

  /** All of a user's drafts (at most one per flow), newest first. */
  async listForUser(userId: string): Promise<OrderDraft[]> {
    return this.repo.find({
      where: { userId },
      order: { clientUpdatedAt: 'DESC' },
    });
  }

  /** Discard the user's draft for a flow. Safe to call when none exists. */
  async remove(userId: string, flowKind: OrderDraftFlow): Promise<void> {
    await this.repo.delete({ userId, flowKind });
  }

  /** Housekeeping: delete drafts untouched for more than `days` days. */
  async purgeOlderThan(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const res = await this.repo.delete({ clientUpdatedAt: LessThan(cutoff) });
    return res.affected ?? 0;
  }
}
