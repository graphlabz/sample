import { db } from "./db";
import { estimates, savedEstimates, pricingTemplates, userCredits, creditTransactions, type InsertEstimate, type InsertSavedEstimate, type InsertPricingTemplate, type UserCredits, type ReferralStats, type RewardTimestamps, type InsertCreditTransaction, type CreditTransaction } from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";

export interface IStorage {
  createEstimate(estimate: InsertEstimate): Promise<typeof estimates.$inferSelect>;
  getEstimates(): Promise<typeof estimates.$inferSelect[]>;
  createSavedEstimate(estimate: InsertSavedEstimate): Promise<typeof savedEstimates.$inferSelect>;
  getSavedEstimates(): Promise<typeof savedEstimates.$inferSelect[]>;
  deleteSavedEstimate(id: number): Promise<boolean>;
  renameSavedEstimate(id: number, name: string): Promise<typeof savedEstimates.$inferSelect | null>;
  // Pricing Templates
  createPricingTemplate(template: InsertPricingTemplate): Promise<typeof pricingTemplates.$inferSelect>;
  getPricingTemplates(userId: string): Promise<typeof pricingTemplates.$inferSelect[]>;
  updatePricingTemplateName(id: number, userId: string, name: string): Promise<typeof pricingTemplates.$inferSelect | null>;
  deletePricingTemplate(id: number, userId: string): Promise<boolean>;
  // User Credits
  getUserCredits(userId: string): Promise<UserCredits | null>;
  createOrUpdateUserCredits(userId: string, data: Partial<Omit<UserCredits, 'id' | 'userId' | 'createdAt' | 'updatedAt'>>): Promise<UserCredits>;
  updateBalance(userId: string, newBalance: number): Promise<UserCredits | null>;
  addProcessedReferral(userId: string, referredUserId: string): Promise<UserCredits | null>;
  // Credit Transactions
  createCreditTransaction(transaction: InsertCreditTransaction): Promise<CreditTransaction>;
  getCreditTransactions(userId: string): Promise<CreditTransaction[]>;
  getCreditTransactionBySessionId(sessionId: string): Promise<CreditTransaction | null>;
}

export class DatabaseStorage implements IStorage {
  async createEstimate(estimate: InsertEstimate) {
    const [newEstimate] = await db.insert(estimates).values(estimate).returning();
    return newEstimate;
  }

  async getEstimates() {
    return await db.select().from(estimates);
  }

  async createSavedEstimate(estimate: InsertSavedEstimate) {
    const [newEstimate] = await db.insert(savedEstimates).values(estimate as any).returning();
    return newEstimate;
  }

  async getSavedEstimates() {
    return await db.select().from(savedEstimates).orderBy(savedEstimates.createdAt);
  }

  async deleteSavedEstimate(id: number) {
    const result = await db.delete(savedEstimates).where(eq(savedEstimates.id, id)).returning();
    return result.length > 0;
  }

  async renameSavedEstimate(id: number, name: string) {
    const [updated] = await db
      .update(savedEstimates)
      .set({ name })
      .where(eq(savedEstimates.id, id))
      .returning();
    return updated || null;
  }

  async createPricingTemplate(template: InsertPricingTemplate) {
    const [newTemplate] = await db.insert(pricingTemplates).values(template as any).returning();
    return newTemplate;
  }

  async getPricingTemplates(userId: string) {
    return await db.select().from(pricingTemplates).where(eq(pricingTemplates.userId, userId)).orderBy(pricingTemplates.createdAt);
  }

  async updatePricingTemplateName(id: number, userId: string, name: string) {
    const [updated] = await db
      .update(pricingTemplates)
      .set({ name, updatedAt: new Date() })
      .where(and(eq(pricingTemplates.id, id), eq(pricingTemplates.userId, userId)))
      .returning();
    return updated || null;
  }

  async deletePricingTemplate(id: number, userId: string) {
    const result = await db
      .delete(pricingTemplates)
      .where(and(eq(pricingTemplates.id, id), eq(pricingTemplates.userId, userId)))
      .returning();
    return result.length > 0;
  }

  // User Credits methods
  async getUserCredits(userId: string): Promise<UserCredits | null> {
    const [credits] = await db.select().from(userCredits).where(eq(userCredits.userId, userId));
    return credits || null;
  }

  async createOrUpdateUserCredits(userId: string, data: Partial<Omit<UserCredits, 'id' | 'userId' | 'createdAt' | 'updatedAt'>>): Promise<UserCredits> {
    const existing = await this.getUserCredits(userId);
    
    if (existing) {
      const [updated] = await db
        .update(userCredits)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(userCredits.userId, userId))
        .returning();
      return updated;
    } else {
      const defaultRewards: RewardTimestamps = { firstLoginRewardGranted: false, lastDailyRewardDate: null };
      const defaultReferralStats: ReferralStats = { totalReferrals: 0, totalEarned: 0 };
      const [created] = await db
        .insert(userCredits)
        .values({
          userId,
          balance: data.balance ?? 0,
          rewards: data.rewards ?? defaultRewards,
          referralStats: data.referralStats ?? defaultReferralStats,
          processedReferrals: data.processedReferrals ?? [],
          hasSeenCreditsPanel: data.hasSeenCreditsPanel ?? false,
        } as any)
        .returning();
      return created;
    }
  }

  async updateBalance(userId: string, newBalance: number): Promise<UserCredits | null> {
    const [updated] = await db
      .update(userCredits)
      .set({ balance: newBalance, updatedAt: new Date() })
      .where(eq(userCredits.userId, userId))
      .returning();
    return updated || null;
  }

  async addProcessedReferral(userId: string, referredUserId: string): Promise<UserCredits | null> {
    const existing = await this.getUserCredits(userId);
    if (!existing) return null;
    
    const processedReferrals = [...(existing.processedReferrals || []), referredUserId];
    const [updated] = await db
      .update(userCredits)
      .set({ processedReferrals, updatedAt: new Date() })
      .where(eq(userCredits.userId, userId))
      .returning();
    return updated || null;
  }

  // Credit Transaction methods
  async createCreditTransaction(transaction: InsertCreditTransaction): Promise<CreditTransaction> {
    const [newTransaction] = await db.insert(creditTransactions).values(transaction as any).returning();
    return newTransaction;
  }

  async getCreditTransactions(userId: string): Promise<CreditTransaction[]> {
    return await db.select().from(creditTransactions).where(eq(creditTransactions.userId, userId)).orderBy(desc(creditTransactions.createdAt));
  }

  async getCreditTransactionBySessionId(sessionId: string): Promise<CreditTransaction | null> {
    const [transaction] = await db.select().from(creditTransactions).where(eq(creditTransactions.paymongoSessionId, sessionId));
    return transaction || null;
  }
}

export const storage = new DatabaseStorage();
